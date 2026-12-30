import { BadRequestException, ConflictException, Injectable, Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { ActorRoleService } from '../../identity-access/user/actor-role.service';
import { ACTOR_ROLE } from '../../../common/constants/actor-role.constant';
import { LabTaskService } from '../lab-task-intake/lab-task.service';
import { BUCKET_NAME, deleteFileFromS3, minioClient } from '../../../common/configs/upload.config';
import { presignDiagnosticFile, uploadDiagnosticFile } from '../lab-result-entry/diagnostic-upload.config';
import { ChestXrayClassification, ChestXrayClassifier } from './chest-xray-classifier.port';
import { ImageClassificationDto } from './dtos/image-classification.dto';
import { inspectMedicalImage } from './vlm/image-sanitize';
import { ScanIssue } from './lab-ocr.types';

/**
 * Bước 1 của luồng X-quang: KTV upload ảnh -> VLM phân loại -> (đạt) lưu ảnh vào S3/MinIO + trả KHUNG NHẬP tham số; (bị từ chối) 422, không lưu.
 * VLM tắt/lỗi -> vẫn nhận ảnh kèm cảnh báo MODEL_CHECK_UNAVAILABLE. Danh tính KHÔNG được kiểm tra từ ảnh (ảnh không có chữ định danh).
 */
@Injectable()
export class LabXrayScanService {
    private readonly logger = new Logger(LabXrayScanService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly actorRoleService: ActorRoleService,
        private readonly labTaskService: LabTaskService,
        private readonly classifier: ChestXrayClassifier,
    ) { }

    /** Chỉ phân loại ảnh để FE đối chiếu: không heuristic, không OCR, không lưu ảnh. */
    async classify(file: Express.Multer.File | undefined, userId: string): Promise<ImageClassificationDto> {
        await this.actorRoleService.assertActorRole(userId, [ACTOR_ROLE.LAB_STAFF]);
        if (!file?.buffer?.length) throw new BadRequestException('Thiếu ảnh (field "file").');

        const result = await this.classifier.classify(file.buffer);
        // Không kiểm tra được KHÁC với ảnh không hợp lệ -> báo lỗi, không trả INVALID.
        if (!result?.imageType) {
            throw new ServiceUnavailableException({
                statusCode: 503,
                code: 'CLASSIFIER_UNAVAILABLE',
                message: 'Chưa phân loại được ảnh, vui lòng thử lại hoặc kiểm tra bằng mắt.',
            });
        }
        return { category: result.imageType, confidence: result.confidence };
    }

    async scan(taskId: string, file: Express.Multer.File | undefined, userId: string) {
        await this.actorRoleService.assertActorRole(userId, [ACTOR_ROLE.LAB_STAFF]);
        if (!file?.buffer?.length) throw new BadRequestException('Thiếu ảnh X-quang (field "file").');

        await this.labTaskService.assertReadyForResultEntry(taskId);
        const task = await this.prisma.diagnosticTask.findUniqueOrThrow({
            where: { taskId },
            include: {
                result: { select: { resultId: true, signedAt: true } },
                orderItem: { include: { service: true, order: { include: { encounter: { include: { patient: true } } } } } },
            },
        });
        const service = task.orderItem.service;
        if (service.modality !== 'xray') throw new BadRequestException('Bước này chỉ áp dụng cho dịch vụ X-quang (modality xray).');
        if (task.result?.signedAt) throw new ConflictException('Kết quả đã được ký, không thể thay ảnh.');

        // 1) ảnh phải giải mã được và đủ lớn
        const info = await inspectMedicalImage(file.buffer).catch((e) => {
            throw new BadRequestException((e as Error).message);
        });

        // 2) VLM phân loại: là lớp kiểm tra nội dung ảnh duy nhất
        const model: ChestXrayClassification | null = await this.classifier.classify(file.buffer).catch((e) => {
            this.logger.warn(`Classifier lỗi: ${(e as Error).message}`);
            return null;
        });
        const issues: ScanIssue[] = [];
        if (!model) {
            issues.push({ severity: 'warning', code: 'MODEL_CHECK_UNAVAILABLE', message: 'Chưa kiểm tra được loại ảnh bằng mô hình — KTV xác nhận bằng mắt đây là X-quang ngực thẳng.' });
        } else if (!model.isChestXray && model.confidence >= 0.5) {
            const message = `${this.describeModelRejection(model)} (độ tin cậy ${Math.round(model.confidence * 100)}%).`;
            await this.prisma.labOcrScan.create({
                data: {
                    taskId, uploadedByUserId: userId, imageObjectName: '-', imageSha256: info.sha256, scanKind: 'chest_xray', status: 'rejected',
                    rejectReason: message.slice(0, 255), avgConfidence: 0,
                    issues: [{ severity: 'error', code: 'CLASSIFIER_REJECTED', message }] as unknown as object,
                },
            });
            this.logger.warn(`X-quang bị từ chối (CLASSIFIER_REJECTED) cho task ${taskId}`);
            throw new UnprocessableEntityException({
                statusCode: 422, error: 'XRAY_IMAGE_REJECTED', code: 'CLASSIFIER_REJECTED', message,
                issues: [{ severity: 'error', code: 'CLASSIFIER_REJECTED', message }],
            });
        } else if (!model.isChestXray) {
            issues.push({ severity: 'warning', code: 'MODEL_CHECK_UNCERTAIN', message: 'Mô hình không chắc đây là X-quang ngực thẳng — KTV xác nhận bằng mắt trước khi lưu.' });
        }
        const view = model?.view === 'PA' || model?.view === 'AP' ? model.view : 'unknown';
        const score = model?.isChestXray ? Math.round(model.confidence * 100) : 0;

        // 3) lưu ảnh vào S3/MinIO (hoặc tái sử dụng địa chỉ ảnh cũ cùng sha256 nếu còn tồn tại trên storage), thay thế các lần quét đạt trước đó
        const existingStored = await this.prisma.labOcrScan.findFirst({
            where: { imageSha256: info.sha256, scanKind: 'chest_xray', status: 'accepted', imageObjectName: { not: '-' } },
            select: { imageObjectName: true },
            orderBy: { createdAt: 'desc' },
        });
        const reusableObjectName =
            existingStored?.imageObjectName && (await minioClient.statObject(BUCKET_NAME, existingStored.imageObjectName))
                ? existingStored.imageObjectName
                : null;
        const imageObjectName =
            reusableObjectName ?? (await uploadDiagnosticFile(file, `xray/${taskId}`)).objectName;
        const previous = await this.prisma.labOcrScan.findMany({ where: { taskId, scanKind: 'chest_xray', status: 'accepted' } });
        const scan = await this.prisma.labOcrScan.create({
            data: {
                taskId, uploadedByUserId: userId, imageObjectName, imageSha256: info.sha256, scanKind: 'chest_xray', status: 'accepted',
                avgConfidence: 0,
                extracted: { mimeType: file.mimetype, sizeBytes: file.size, view, score, classifier: model } as unknown as object,
                issues: issues as unknown as object,
            },
        });
        for (const old of previous) {
            await this.prisma.labOcrScan.update({ where: { scanId: old.scanId }, data: { status: 'superseded' } });
            if (old.imageObjectName === imageObjectName) continue;
            const [usedInAttachments, usedInOtherScans] = await Promise.all([
                this.prisma.diagnosticResultAttachment.count({ where: { fileUrl: old.imageObjectName } }),
                this.prisma.labOcrScan.count({
                    where: { imageObjectName: old.imageObjectName, status: 'accepted', scanId: { not: old.scanId } },
                }),
            ]);
            if (usedInAttachments === 0 && usedInOtherScans === 0) {
                await deleteFileFromS3(old.imageObjectName);
            }
        }

        // 4) khung nhập tham số của dịch vụ
        const params = await this.prisma.resultParameter.findMany({
            where: { serviceId: service.serviceId, isActive: true },
            orderBy: { displayOrder: 'asc' },
        });
        const imageUrl = await presignDiagnosticFile(imageObjectName);
        // Giữ nguyên cấu trúc response cũ cho FE; các trường từng lấy từ heuristic/OCR nay trả giá trị trung tính.
        const structureConfidence: 'high' | 'medium' | 'low' = score >= 70 ? 'high' : score >= 50 ? 'medium' : 'low';
        this.logger.log(`X-quang đạt cho task ${taskId} (model ${score}, view ${view}) -> ${imageObjectName}`);

        return {
            scanId: scan.scanId,
            status: 'accepted' as const,
            image: { url: imageUrl, expiresInSeconds: 900, width: info.width, height: info.height, sha256: info.sha256, suggestedRotationDegrees: 0, wasColor: info.wasColor },
            validation: {
                score,
                confidence: structureConfidence === 'high' ? ('medium' as const) : structureConfidence, // chưa xác minh danh tính nên không báo 'high'
                structureConfidence,
                identityVerified: false,
                advisory: 'Chưa xác minh được danh tính từ ảnh — BẮT BUỘC đối chiếu đúng bệnh nhân trước khi lưu.',
                view,
                evidence: { structure: !!model?.isChestXray, ocrChestKeywords: [] as string[], ocrViewMarkers: [] as string[], textLines: 0 },
                studyDate: null,
                modelChecked: !!model,
                modelImageType: model?.imageType ?? null,
                modelConfidence: model?.confidence ?? null,
                note: 'Phân loại ảnh bằng mô hình, KHÔNG phải chẩn đoán; KTV đối chiếu bằng mắt trước khi lưu.',
            },
            patientCheck: { status: 'unverified' as const, sheetName: null, sheetDobYear: null, sheetGender: null },
            issues,
            form: {
                serviceCode: service.serviceCode,
                serviceName: service.serviceName,
                fields: params.map((p) => ({ parameterId: p.parameterId, parameterCode: p.parameterCode, parameterName: p.parameterName, dataType: p.dataType, unit: p.unit, displayOrder: p.displayOrder })),
                narrative: ['findings', 'overallConclusion'],
            },
        };
    }

    private describeModelRejection(c: ChestXrayClassification): string {
        if (c.imageType === 'ECHOCARDIOGRAM') return 'Mô hình phân loại ảnh cho rằng đây là ảnh SIÊU ÂM TIM, không phải X-quang ngực';
        if (c.imageType === 'CHEST_XRAY' && c.view === 'LATERAL') return 'Mô hình phân loại ảnh cho rằng đây là phim NGHIÊNG, cần phim ngực thẳng (PA/AP)';
        return 'Mô hình phân loại ảnh cho rằng đây KHÔNG phải X-quang ngực thẳng';
    }
}
