import { BadRequestException, ConflictException, Injectable, Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { ActorRoleService } from '../../identity-access/user/actor-role.service';
import { ACTOR_ROLE } from '../../../common/constants/actor-role.constant';
import { LabTaskService } from '../lab-task-intake/lab-task.service';
import { BUCKET_NAME, deleteFileFromS3, minioClient } from '../../../common/configs/upload.config';
import { presignDiagnosticFile, uploadDiagnosticFile } from '../lab-result-entry/diagnostic-upload.config';
import { LabOcrEngine } from './ocr-engine.port';
import { ChestXrayClassification, ChestXrayClassifier } from './chest-xray-classifier.port';
import { ImageClassificationDto } from './dtos/image-classification.dto';
import { runChestXrayPipeline } from './chest-xray.pipeline';

/**
 * Bước 1 của luồng X-quang: KTV upload ảnh -> kiểm tra ảnh + OCR chữ cháy -> (đạt) lưu ảnh vào S3/MinIO + trả KHUNG NHẬP các tham số của dịch vụ
 * (CTR, ...); (không đạt) 422, ảnh KHÔNG được lưu. Bước 2: POST /lab-tasks/:id/results kèm ocrScanId -> ảnh được đính kèm làm ảnh chính.
 */
@Injectable()
export class LabXrayScanService {
    private readonly logger = new Logger(LabXrayScanService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly actorRoleService: ActorRoleService,
        private readonly labTaskService: LabTaskService,
        private readonly engine: LabOcrEngine,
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
        const patient = task.orderItem.order.encounter.patient;

        // 1) ảnh màu -> xám, thử nhiều góc xoay, OCR chữ cháy, xác thực (xem chest-xray.pipeline.ts)
        let result;
        try {
            result = await runChestXrayPipeline(
                file.buffer,
                this.engine,
                {
                    patient: { fullName: patient.fullName, dateOfBirth: patient.dateOfBirth, gender: patient.gender },
                },
                // Cho phép tái sử dụng ảnh đã quét trước đó (sẽ dùng lại imageObjectName cũ trên S3/MinIO thay vì chặn 422).
                async () => false,
            );
        } catch (e) {
            const m = (e as Error).message;
            if (m.startsWith('XRAY_IMAGE_INVALID:')) throw new BadRequestException(m.slice('XRAY_IMAGE_INVALID:'.length));
            throw e;
        }
        const { verdict, orientation, prep, doc, rotationDeg } = result;

        // 2) mô hình phân loại (nếu có) — có quyền phủ quyết
        let classifierVerdict: ChestXrayClassification | null = null;
        if (verdict.accepted) {
            classifierVerdict = await this.classifier.classify(file.buffer).catch((e) => {
                this.logger.warn(`Classifier lỗi, bỏ qua: ${(e as Error).message}`);
                return null;
            });
            if (classifierVerdict && !classifierVerdict.isChestXray && classifierVerdict.confidence >= 0.5) {
                verdict.accepted = false;
                verdict.rejectCode = null;
                verdict.rejectMessage = `${this.describeModelRejection(classifierVerdict)} (độ tin cậy ${Math.round(classifierVerdict.confidence * 100)}%).`;
            } else if (!classifierVerdict && this.classifier.enabled) {
                // Mô hình đang bật nhưng không kiểm tra được (xử lý ảnh / VLM lỗi) — KTV phải tự đối chiếu.
                verdict.issues.push({ severity: 'warning', code: 'MODEL_CHECK_UNAVAILABLE', message: 'Chưa kiểm tra được loại ảnh bằng mô hình — KTV xác nhận bằng mắt đây là X-quang ngực thẳng.' });
            } else if (classifierVerdict && !classifierVerdict.isChestXray) {
                // Mô hình không nhận là phim ngực thẳng nhưng độ tin cậy < 50%: không từ chối, nhưng không được im lặng.
                verdict.issues.push({ severity: 'warning', code: 'MODEL_CHECK_UNCERTAIN', message: 'Mô hình không chắc đây là X-quang ngực thẳng — KTV xác nhận bằng mắt trước khi lưu.' });
            }
        }

        if (!verdict.accepted) {
            await this.prisma.labOcrScan.create({
                data: {
                    taskId, uploadedByUserId: userId, imageObjectName: '-', imageSha256: prep.sha256, scanKind: 'chest_xray', status: 'rejected',
                    rejectReason: (verdict.rejectMessage ?? '').slice(0, 255),
                    avgConfidence: Number(doc.avgConfidence.toFixed(2)),
                    issues: verdict.issues as unknown as object,
                },
            });
            this.logger.warn(`X-quang bị từ chối (${verdict.rejectCode ?? 'CLASSIFIER_REJECTED'}) cho task ${taskId}`);
            throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'XRAY_IMAGE_REJECTED',
                code: verdict.rejectCode ?? 'CLASSIFIER_REJECTED',
                message: verdict.rejectMessage,
                issues: verdict.issues,
                patientCheck: verdict.patientCheck,
            });
        }

        // 3) lưu ảnh vào S3/MinIO (hoặc tái sử dụng địa chỉ ảnh cũ cùng sha256 nếu còn tồn tại trên storage), thay thế các lần quét đạt trước đó
        const existingStored = await this.prisma.labOcrScan.findFirst({
            where: { imageSha256: prep.sha256, scanKind: 'chest_xray', status: 'accepted', imageObjectName: { not: '-' } },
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
                taskId, uploadedByUserId: userId, imageObjectName, imageSha256: prep.sha256, scanKind: 'chest_xray', status: 'accepted',
                avgConfidence: Number(doc.avgConfidence.toFixed(2)),
                rawText: doc.text.slice(0, 5000),
                extracted: { mimeType: file.mimetype, sizeBytes: file.size, view: verdict.view, score: verdict.score, studyDate: verdict.studyDate, classifier: classifierVerdict } as unknown as object,
                issues: verdict.issues as unknown as object,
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
        const structureConfidence: 'high' | 'medium' | 'low' = verdict.score >= 70 ? 'high' : verdict.score >= 50 ? 'medium' : 'low';
        const identityVerified = verdict.patientCheck.status === 'match';
        this.logger.log(`X-quang đạt cho task ${taskId} (score ${verdict.score}, view ${verdict.view}) -> ${imageObjectName}`);

        return {
            scanId: scan.scanId,
            status: 'accepted' as const,
            image: { url: imageUrl, expiresInSeconds: 900, width: prep.originalWidth, height: prep.originalHeight, sha256: prep.sha256, suggestedRotationDegrees: rotationDeg, wasColor: orientation.wasColor },
            validation: {
                score: verdict.score,
                // `confidence` CHỈ phản ánh mức giống cấu trúc phim ngực thẳng, KHÔNG nói gì về việc ảnh có đúng bệnh nhân hay không.
                // Khi chưa xác minh được danh tính từ chữ cháy trên phim thì không để hiện 'high' (tránh KTV ỷ lại) — xem identityVerified.
                confidence: identityVerified ? structureConfidence : structureConfidence === 'high' ? 'medium' : structureConfidence,
                structureConfidence,
                identityVerified,
                ...(identityVerified ? {} : { advisory: 'Chưa xác minh được danh tính từ ảnh — BẮT BUỘC đối chiếu họ tên/mã bệnh nhân với phim bằng mắt trước khi lưu.' }),
                view: verdict.view,
                evidence: verdict.evidence,
                studyDate: verdict.studyDate,
                modelChecked: !!classifierVerdict,
                modelImageType: classifierVerdict?.imageType ?? null,
                modelConfidence: classifierVerdict?.confidence ?? null,
                note: 'Kiểm tra bằng heuristic ảnh + OCR chữ cháy, KHÔNG phải chẩn đoán; KTV đối chiếu bằng mắt trước khi lưu.',
            },
            patientCheck: verdict.patientCheck,
            issues: verdict.issues,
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
