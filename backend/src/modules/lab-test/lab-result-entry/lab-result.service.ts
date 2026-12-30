import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, Logger, NotFoundException, Optional, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, ResultParameter } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { LabTaskService } from '../lab-task-intake/lab-task.service';
import { DiagnosticProgressService } from '../lab-task-intake/diagnostic-progress.service';
import { SubmitLabResultDto } from './dtos/submit-lab-result.dto';
import { UpdateLabResultDto } from './dtos/update-lab-result.dto';
import { ReviewLabResultDto } from './dtos/review-lab-result.dto';
import { LabResultValueDto } from './dtos/lab-result-value.dto';
import { AddLabAttachmentDto } from './dtos/add-lab-attachment.dto';
import { LabResultSubmittedEvent, LAB_RESULT_SUBMITTED_EVENT } from '../lab-anomaly/events/lab-result-submitted.event';
import { ActorRoleService } from '../../identity-access/user/actor-role.service';
import { ACTOR_ROLE } from '../../../common/constants/actor-role.constant';
import { CompleteLabResultDto } from './dtos/complete-lab-result.dto';
import { SignLabResultDto } from './dtos/sign-lab-result.dto';
import { BLOOD_PARAM_BY_CODE } from '../lab-ocr/blood-parameter.catalog';
import { LabOcrService } from '../lab-ocr/lab-ocr.service';
import { ChestXrayClassifier } from '../lab-ocr/chest-xray-classifier.port';
import { BUCKET_NAME, deleteFileFromS3, minioClient } from '../../../common/configs/upload.config';
import { ECG_SIGNAL_STORAGE, EcgSignalStorage } from '../ecg-recording/ecg-signal-storage.port';
import { isStreamableFormat, parseEcgSignal } from '../ecg-stream/ecg-signal-reader';
import { buildEcgLeadWaveformImages } from './ecg-waveform-image.builder';
import {
    DIAGNOSTIC_URL_EXPIRY_SECONDS,
    assertFileSignature,
    isExternalUrl,
    presignDiagnosticFile,
    uploadDiagnosticFile,
} from './diagnostic-upload.config';

/** Tệp được tính là "hình ảnh" khi hoàn tất báo cáo hình ảnh. */
const IMAGE_FILE_TYPES = ['dicom', 'image', 'video'];

type ResolvedValue = {
    parameterId: string;
    valueNumeric: number | null;
    valueBoolean: boolean | null;
    valueText: string | null;
};

const SAFE_USER_SELECT = { userId: true, email: true, profile: { select: { fullName: true } } } as const;

/** Ký sai mật khẩu quá nhiều lần -> tạm khoá ký (chống dò mật khẩu bằng JWT bị lộ). */
const SIGN_MAX_FAILURES = 5;
const SIGN_FAILURE_WINDOW_MS = 10 * 60 * 1000;

/** Sai lệch thời gian cho phép giữa đồng hồ client và server khi KTV nhập resultedAt/performedAt. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const RESULT_INCLUDE = {
    values: { include: { parameter: true, alerts: true } },
    attachments: true,
    enteredByUser: { select: SAFE_USER_SELECT },
    reviewedByUser: { select: SAFE_USER_SELECT },
    completedByUser: { select: SAFE_USER_SELECT },
    signedByUser: { select: SAFE_USER_SELECT },
    task: { include: { orderItem: { include: { service: true } }, diagnosticRoom: true } },
} satisfies Prisma.DiagnosticResultInclude;

/**
 * SE04 — Nhập/tra cứu kết quả cận lâm sàng (DiagnosticResult + ResultValue) và tệp đính kèm.
 *
 * VÒNG ĐỜI CHỐT KẾT QUẢ (áp dụng cho MỌI loại kết quả — máu, ECG, siêu âm, X-quang):
 *   1. NHẬP    POST /lab-tasks/:id/results (hoặc PATCH /lab-results/:id) -> bản nháp 'preliminary'. Task vẫn 'in_progress'.
 *              Detection + cảnh báo realtime chạy ngay sau mỗi lần lưu (event 'lab-result.submitted').
 *   2. COMPLETE POST /lab-results/:id/complete (KTV) -> kiểm đủ dữ liệu theo resultKind (chỉ số: có ít nhất một giá trị) -> completedAt.
 *              Sửa nội dung sau Complete -> completedAt bị xoá, phải Complete lại.
 *   3. KÝ      POST /lab-results/:id/sign (đúng KTV đã Complete) -> xác thực mật khẩu (bcrypt, như ký đơn thuốc) -> signedAt +
 *              signatureHash (sha256 nội dung) -> resultStatus 'final' -> task 'completed' -> Order/Encounter tính lại.
 *              Đã ký = KHOÁ: không sửa/đính kèm/xoá tệp. Chưa ký thì vẫn nhập lại được.
 * Lab completion (Encounter 'awaiting_review') chỉ xảy ra khi MỌI task không-huỷ đã completed, tức MỌI kết quả đã Complete + ký
 * (DiagnosticProgressService tính từ trạng thái task — không đổi).
 *
 * Yêu cầu dữ liệu theo ServiceCatalog.resultKind: parametric (values) · image_report (findings/kết luận + hình hoặc lý do không có hình)
 * · waveform (ECG: findings hoặc đã có EcgRecording hoàn tất). XÉT NGHIỆM MÁU = 1 dịch vụ Full panel (BLOODFULL): danh mục chỉ số của panel
 * là kho tham số để chọn nhập, KHÔNG bắt buộc đủ khi Complete.
 */
@Injectable()
export class LabResultService {
    private readonly logger = new Logger(LabResultService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly labTaskService: LabTaskService,
        private readonly progress: DiagnosticProgressService,
        private readonly eventEmitter: EventEmitter2,
        private readonly actorRoleService: ActorRoleService,
        private readonly labOcrService: LabOcrService,
        @Optional() @Inject(ECG_SIGNAL_STORAGE) private readonly ecgStorage?: EcgSignalStorage,
        @Optional() private readonly imageClassifier?: ChestXrayClassifier,
    ) { }

    private readonly signFailures = new Map<string, { count: number; first: number }>();

    /** Validate + chuẩn hoá values theo ResultParameter.dataType; tham số phải thuộc đúng dịch vụ của task. */
    private async resolveAndValidateValues(values: LabResultValueDto[], serviceId: string, modality?: string): Promise<ResolvedValue[]> {
        const parameterIds = values.map((v) => v.parameterId);
        if (new Set(parameterIds).size !== parameterIds.length) {
            throw new BadRequestException('Danh sách chỉ số có tham số bị trùng.');
        }

        const parameters = await this.prisma.resultParameter.findMany({ where: { parameterId: { in: parameterIds } } });
        const paramById = new Map<string, ResultParameter>(parameters.map((p) => [p.parameterId, p]));

        const missing = parameterIds.filter((id) => !paramById.has(id));
        if (missing.length > 0) {
            throw new BadRequestException(`Không tìm thấy tham số kết quả: ${missing.join(', ')}`);
        }

        return values.map((v) => {
            const parameter = paramById.get(v.parameterId)!;
            if (parameter.serviceId !== serviceId) {
                throw new BadRequestException(`Tham số '${parameter.parameterCode}' không thuộc dịch vụ của nhiệm vụ này.`);
            }

            const resolved: ResolvedValue = { parameterId: v.parameterId, valueNumeric: null, valueBoolean: null, valueText: null };
            switch (parameter.dataType) {
                case 'numeric':
                    if (v.valueNumeric === undefined || v.valueNumeric === null) {
                        throw new BadRequestException(`Tham số '${parameter.parameterCode}' yêu cầu giá trị số (valueNumeric).`);
                    }
                    if (!Number.isFinite(v.valueNumeric) || v.valueNumeric < 0) {
                        throw new BadRequestException(`Tham số '${parameter.parameterCode}' phải là số không âm.`);
                    }
                    if (modality === 'blood_test') {
                        // Khoảng sinh lý khả dĩ (đơn vị chuẩn của hệ thống): chặn sai đơn vị/mất dấu thập phân khi nhập tay.
                        const spec = BLOOD_PARAM_BY_CODE.get(parameter.parameterCode);
                        if (spec && (v.valueNumeric < spec.plausible[0] || v.valueNumeric > spec.plausible[1])) {
                            throw new BadRequestException(
                                `${parameter.parameterCode} = ${v.valueNumeric} ${spec.canonicalUnit} nằm ngoài khoảng sinh lý khả dĩ ` +
                                `[${spec.plausible[0]}–${spec.plausible[1]}]. Kiểm tra đơn vị (${spec.canonicalUnit}) và dấu thập phân.`,
                            );
                        }
                    }
                    resolved.valueNumeric = v.valueNumeric;
                    break;
                case 'boolean':
                    if (typeof v.valueBoolean !== 'boolean') {
                        throw new BadRequestException(`Tham số '${parameter.parameterCode}' yêu cầu giá trị đúng/sai (valueBoolean).`);
                    }
                    resolved.valueBoolean = v.valueBoolean;
                    break;
                default: // text
                    if (!v.valueText) {
                        throw new BadRequestException(`Tham số '${parameter.parameterCode}' yêu cầu giá trị dạng chữ (valueText).`);
                    }
                    resolved.valueText = v.valueText;
            }
            return resolved;
        });
    }

    private hasText(s?: string | null): boolean {
        return typeof s === 'string' && s.trim().length > 0;
    }

    private assertTimes(dto: { performedAt?: string; resultedAt?: string }) {
        const now = Date.now();
        const performed = dto.performedAt ? new Date(dto.performedAt).getTime() : null;
        const resulted = dto.resultedAt ? new Date(dto.resultedAt).getTime() : null;
        if (performed !== null && performed > now + CLOCK_SKEW_MS) throw new BadRequestException('performedAt không được ở tương lai.');
        if (resulted !== null && resulted > now + CLOCK_SKEW_MS) throw new BadRequestException('resultedAt không được ở tương lai.');
        if (performed !== null && resulted !== null && resulted < performed) throw new BadRequestException('resultedAt không được trước performedAt.');
    }

    /** Kết quả đã ký = khoá. Mọi thao tác sửa đều phải qua đây. */
    private assertEditable(result: { signedAt: Date | null; resultStatus: string; task: { status: string } }) {
        if (result.signedAt) throw new ConflictException('Kết quả đã được ký số và bị khoá, không thể chỉnh sửa.');
        if (result.resultStatus === 'cancelled') throw new BadRequestException('Kết quả đã bị huỷ.');
        if (result.task.status !== 'in_progress') {
            throw new BadRequestException(`Nhiệm vụ đang ở trạng thái '${result.task.status}', không thể chỉnh sửa kết quả.`);
        }
    }

    /** Sửa nội dung sau khi đã Complete (nhưng chưa ký) -> phải Complete lại. */
    private clearCompletionData() {
        return { completedAt: null, completedByUserId: null } as const;
    }

    /** sha256 nội dung kết quả (giá trị, mô tả, kết luận, tệp) — lưu lúc ký để phát hiện sửa sau ký. */
    private computeContentHash(r: {
        resultId: string; taskId: string; findings: string | null; overallConclusion: string | null;
        values: { valueNumeric: Prisma.Decimal | null; valueBoolean: boolean | null; valueText: string | null; parameter: { parameterCode: string } }[];
        attachments: { attachmentId: string; fileUrl: string }[];
    }): string {
        const payload = {
            v: 1,
            resultId: r.resultId,
            taskId: r.taskId,
            findings: r.findings ?? '',
            overallConclusion: r.overallConclusion ?? '',
            values: r.values
                .map((x) => ({ c: x.parameter.parameterCode, n: x.valueNumeric === null ? null : new Prisma.Decimal(x.valueNumeric).toFixed(4), b: x.valueBoolean, t: x.valueText }))
                .sort((a, b) => a.c.localeCompare(b.c)),
            attachments: r.attachments.map((a) => [a.attachmentId, a.fileUrl]).sort((a, b) => a[0].localeCompare(b[0])),
        };
        return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    }

    /** Tạo bản ghi đính kèm từ lần quét đã đạt (phiếu máu: role 'report'; X-quang: ảnh chính 'primary'). */
    private scanAttachmentData(scan: { scanId: string; scanKind: string; imageObjectName: string; extracted: unknown }, resultId: string, userId: string) {
        const meta = (scan.extracted ?? {}) as { mimeType?: string; sizeBytes?: number };
        const xray = scan.scanKind === 'chest_xray';
        return {
            resultId,
            fileType: 'image',
            attachmentRole: xray ? 'primary' : 'report',
            fileUrl: scan.imageObjectName,
            mimeType: xray ? meta.mimeType : undefined,
            sizeBytes: xray && meta.sizeBytes ? BigInt(meta.sizeBytes) : undefined,
            description: xray ? 'Ảnh X-quang ngực (đã xác thực khi upload)' : 'Ảnh phiếu xét nghiệm nguồn (OCR)',
            metadata: { ocrScanId: scan.scanId, scanKind: scan.scanKind },
            uploadedByUserId: userId,
            uploadedAt: new Date(),
        };
    }

    /** Nộp bản NHÁP kết quả lần đầu (task vẫn 'in_progress'). Người nhập (JWT) phải là LAB_STAFF. */
    async submitResult(taskId: string, dto: SubmitLabResultDto, enteredByUserId: string) {
        await this.actorRoleService.assertActorRole(enteredByUserId, [ACTOR_ROLE.LAB_STAFF]);

        await this.labTaskService.assertReadyForResultEntry(taskId);

        const task = await this.prisma.diagnosticTask.findUniqueOrThrow({
            where: { taskId },
            include: { orderItem: { include: { service: true } }, result: { select: { resultId: true } } },
        });
        if (task.result) {
            throw new BadRequestException('Nhiệm vụ này đã có kết quả. Dùng PATCH /lab-results/:id để sửa/bổ sung.');
        }
        if (dto.resultStatus && dto.resultStatus !== 'preliminary') {
            throw new BadRequestException("Chỉ lưu bản nháp ('preliminary'). Kết quả 'final' chỉ được tạo bằng bước ký (POST /lab-results/:id/sign).");
        }
        this.assertTimes(dto);

        const service = task.orderItem.service;
        const hasValues = !!dto.values && dto.values.length > 0;
        const hasNarrative = this.hasText(dto.findings) || this.hasText(dto.overallConclusion);

        if (service.resultKind === 'parametric' && !hasValues) {
            throw new BadRequestException('Dịch vụ dạng chỉ số cần nhập ít nhất một chỉ số kết quả (values).');
        }
        if (service.resultKind === 'image_report' && !hasNarrative) {
            throw new BadRequestException('Dịch vụ dạng báo cáo hình ảnh cần có mô tả (findings) hoặc kết luận (overallConclusion).');
        }
        if (service.resultKind === 'waveform' && !hasNarrative) {
            const recordings = await this.prisma.ecgRecording.count({ where: { taskId, status: 'completed' } });
            if (recordings === 0) {
                throw new BadRequestException(
                    'Kết quả ECG cần có mô tả (findings/kết luận) hoặc ít nhất một bản ghi ECG đã hoàn tất của nhiệm vụ.',
                );
            }
        }

        const isXray = service.modality === 'xray';
        if (isXray && !dto.ocrScanId) {
            throw new BadRequestException('X-quang: phải upload và xác thực ảnh trước (POST /lab-tasks/:id/xray-scan) rồi gửi kèm ocrScanId.');
        }
        const scan = dto.ocrScanId ? await this.labOcrService.getAcceptedScan(dto.ocrScanId, taskId, isXray ? 'chest_xray' : 'blood_sheet') : null;
        const resolvedValues = hasValues ? await this.resolveAndValidateValues(dto.values!, service.serviceId, service.modality) : [];
        const now = new Date();

        const created = await this.prisma.$transaction(async (tx) => {
            const row = await tx.diagnosticResult.create({
                data: {
                    taskId,
                    enteredByUserId,
                    findings: dto.findings,
                    overallConclusion: dto.overallConclusion,
                    resultStatus: 'preliminary',
                    performedAt: dto.performedAt ? new Date(dto.performedAt) : (task.startedAt ?? now),
                    resultedAt: dto.resultedAt ? new Date(dto.resultedAt) : now,
                    values: { create: resolvedValues },
                },
            });
            if (scan) await tx.diagnosticResultAttachment.create({ data: this.scanAttachmentData(scan, row.resultId, enteredByUserId) });
            if (scan && !isXray) {
                await tx.labOcrScan.updateMany({
                    where: { taskId: taskId, scanKind: 'blood_sheet', status: 'accepted', scanId: { not: scan.scanId } },
                    data: { status: 'superseded' },
                });
            }
            return row;
        });

        // Kết quả hình ảnh có thể chỉ có văn bản (không có chỉ số) -> vẫn chạy detection để quét phát hiện nguy kịch trong văn bản.
        if (resolvedValues.length > 0 || hasNarrative) {
            this.eventEmitter.emit(LAB_RESULT_SUBMITTED_EVENT, new LabResultSubmittedEvent(created.resultId, false));
        }
        this.logger.log(`Đã lưu NHÁP kết quả ${created.resultId} cho nhiệm vụ ${taskId} (${service.resultKind}, ${resolvedValues.length} chỉ số${scan ? ', nguồn OCR ' + scan.scanId : ''}) — chờ Complete + ký`);
        return this.getById(created.resultId);
    }

    async getByLabTaskId(taskId: string) {
        const result = await this.prisma.diagnosticResult.findUnique({ where: { taskId }, include: RESULT_INCLUDE });
        if (!result) {
            throw new NotFoundException(`Nhiệm vụ ${taskId} chưa có kết quả`);
        }
        return result;
    }

    async getById(resultId: string) {
        const result = await this.prisma.diagnosticResult.findUnique({ where: { resultId }, include: RESULT_INCLUDE });
        if (!result) {
            throw new NotFoundException(`Không tìm thấy kết quả ${resultId}`);
        }
        return result;
    }

    /**
     * Sửa/bổ sung bản nháp. Chỉ LAB_STAFF. Kết quả đã ký bị khoá. Sửa nội dung sau Complete -> huỷ Complete (phải Complete lại).
     * Detection + cảnh báo realtime chạy lại sau khi lưu.
     */
    async updateResult(resultId: string, dto: UpdateLabResultDto, actingUserId: string) {
        await this.actorRoleService.assertActorRole(actingUserId, [ACTOR_ROLE.LAB_STAFF]);

        const existing = await this.prisma.diagnosticResult.findUnique({
            where: { resultId },
            include: { task: { include: { orderItem: { select: { serviceId: true, service: { select: { serviceId: true, modality: true } } } } } } },
        });
        if (!existing) throw new NotFoundException(`Không tìm thấy kết quả ${resultId}`);
        this.assertEditable(existing);

        if (dto.resultStatus && !['preliminary', 'cancelled'].includes(dto.resultStatus)) {
            throw new BadRequestException("resultStatus chỉ nhận 'preliminary' hoặc 'cancelled'; 'final' do bước ký đặt.");
        }

        const hasValueChanges = !!dto.values && dto.values.length > 0;
        const service = existing.task.orderItem.service;
        const resolvedValues = hasValueChanges ? await this.resolveAndValidateValues(dto.values!, existing.task.orderItem.serviceId, service.modality) : [];
        const isXray = service.modality === 'xray';
        const scan = dto.ocrScanId ? await this.labOcrService.getAcceptedScan(dto.ocrScanId, existing.taskId, isXray ? 'chest_xray' : 'blood_sheet') : null;
        const replacedImages: string[] = [];
        const hasContentChanges = hasValueChanges || dto.findings !== undefined || dto.overallConclusion !== undefined || !!scan;

        await this.prisma.$transaction(async (tx) => {
            await tx.diagnosticResult.update({
                where: { resultId },
                data: {
                    ...(dto.findings !== undefined ? { findings: dto.findings } : {}),
                    ...(dto.overallConclusion !== undefined ? { overallConclusion: dto.overallConclusion } : {}),
                    ...(dto.resultStatus ? { resultStatus: dto.resultStatus } : {}),
                    ...(hasContentChanges ? this.clearCompletionData() : {}),
                },
            });
            if (!isXray && scan && resolvedValues.length > 0) {
                // quét lại phiếu máu OCR mới: xoá các chỉ số cũ không còn nằm trong phiếu mới
                await tx.resultValue.deleteMany({
                    where: { resultId, parameterId: { notIn: resolvedValues.map((v) => v.parameterId) } },
                });
            }
            for (const value of resolvedValues) {
                const { parameterId, ...data } = value;
                await tx.resultValue.upsert({
                    where: { resultId_parameterId: { resultId, parameterId } },
                    create: { resultId, parameterId, ...data },
                    update: data,
                });
            }
            if (scan) {
                // chụp lại X-quang hoặc quét lại phiếu máu OCR: thay ảnh nguồn cũ bằng ảnh mới
                const old = await tx.diagnosticResultAttachment.findMany({
                    where: {
                        resultId,
                        attachmentRole: isXray ? 'primary' : 'report',
                        metadata: { path: ['scanKind'], equals: isXray ? 'chest_xray' : 'blood_sheet' },
                    },
                });
                for (const o of old) {
                    if (o.fileUrl !== scan.imageObjectName) replacedImages.push(o.fileUrl);
                }
                if (old.length) {
                    await tx.diagnosticResultAttachment.deleteMany({ where: { attachmentId: { in: old.map((o) => o.attachmentId) } } });
                }
                await tx.diagnosticResultAttachment.create({ data: this.scanAttachmentData(scan, resultId, actingUserId) });
                if (!isXray) {
                    await tx.labOcrScan.updateMany({
                        where: { taskId: existing.taskId, scanKind: 'blood_sheet', status: 'accepted', scanId: { not: scan.scanId } },
                        data: { status: 'superseded' },
                    });
                }
            }
        });

        for (const key of replacedImages) {
            // Ảnh có thể đang được kết quả/nhiệm vụ khác dùng chung -> chỉ xoá khi không còn ai tham chiếu.
            const [attachments, scans] = await Promise.all([
                this.prisma.diagnosticResultAttachment.count({ where: { fileUrl: key } }),
                this.prisma.labOcrScan.count({ where: { imageObjectName: key, status: 'accepted', taskId: { not: existing.taskId } } }),
            ]);
            if (attachments || scans) continue;
            await deleteFileFromS3(key);
            await this.prisma.labOcrScan.updateMany({ where: { imageObjectName: key }, data: { status: 'superseded' } });
        }
        // Sửa mô tả/kết luận cũng phải chạy lại detection (trước đây chỉ chạy khi có chỉ số thay đổi).
        if (resolvedValues.length > 0 || dto.findings !== undefined || dto.overallConclusion !== undefined) {
            this.eventEmitter.emit(LAB_RESULT_SUBMITTED_EVENT, new LabResultSubmittedEvent(resultId, false));
        }
        this.logger.log(`Đã cập nhật bản nháp ${resultId}${hasContentChanges ? ' (Complete bị huỷ nếu có)' : ''}`);
        return this.getById(resultId);
    }

    /** Bác sĩ đọc/duyệt kết quả ĐÃ KÝ (ECG, siêu âm...): ghi reviewedByUserId/reviewedAt, tuỳ chọn cập nhật kết luận của bác sĩ. Chỉ DOCTOR. */
    async reviewResult(resultId: string, dto: ReviewLabResultDto, reviewerUserId: string) {
        await this.actorRoleService.assertActorRole(reviewerUserId, [ACTOR_ROLE.DOCTOR]);

        const existing = await this.prisma.diagnosticResult.findUnique({ where: { resultId } });
        if (!existing) throw new NotFoundException(`Không tìm thấy kết quả ${resultId}`);
        if (existing.resultStatus === 'cancelled') throw new BadRequestException('Kết quả đã bị huỷ, không thể duyệt.');
        if (!existing.signedAt) throw new BadRequestException('Kết quả chưa được kỹ thuật viên ký số, bác sĩ chưa thể duyệt.');

        await this.prisma.diagnosticResult.update({
            where: { resultId },
            data: {
                reviewedByUserId: reviewerUserId,
                reviewedAt: new Date(),
                // Kết luận của bác sĩ nằm ngoài phạm vi chữ ký KTV (signatureHash gồm cả overallConclusion của KTV) -> không ghi đè
                // nội dung đã ký: bác sĩ chỉ được bổ sung khi KTV chưa có kết luận.
                ...(dto.overallConclusion !== undefined && !existing.overallConclusion ? { overallConclusion: dto.overallConclusion } : {}),
            },
        });
        this.logger.log(`Bác sĩ ${reviewerUserId} đã duyệt kết quả ${resultId}`);
        return this.getById(resultId);
    }

    /** Đính kèm tệp (ảnh X-quang, DICOM, cine-loop, PDF, bản in ECG...). LAB_STAFF; kết quả đã ký bị khoá; thêm tệp huỷ Complete. */
    async addAttachment(resultId: string, dto: AddLabAttachmentDto, uploadedByUserId: string, file?: Express.Multer.File) {
        await this.actorRoleService.assertActorRole(uploadedByUserId, [ACTOR_ROLE.LAB_STAFF]);

        const result = await this.prisma.diagnosticResult.findUnique({ where: { resultId }, include: { task: { select: { status: true, orderItem: { select: { service: { select: { modality: true } } } } } } } });
        if (!result) throw new NotFoundException(`Không tìm thấy kết quả ${resultId}`);
        this.assertEditable(result);

        let metadata: Prisma.InputJsonValue | undefined;
        if (dto.metadata) {
            try {
                metadata = JSON.parse(dto.metadata) as Prisma.InputJsonValue;
            } catch {
                throw new BadRequestException('metadata phải là chuỗi JSON hợp lệ.');
            }
        }

        if (file) assertFileSignature(file, dto.fileType);

        // Siêu âm tim: cùng quy tắc với X-quang, chỉ khác loại được nhận là ECHOCARDIOGRAM. Kiểm tra TRƯỚC khi lưu tệp.
        // DICOM/video/PDF không phân loại được nên bỏ qua.
        const warnings: { severity: 'warning'; code: string; message: string }[] = [];
        if (file && result.task.orderItem?.service.modality === 'echo' && ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
            const model = await this.imageClassifier?.classify(file.buffer).catch(() => null);
            if (!model?.imageType) {
                warnings.push({ severity: 'warning', code: 'MODEL_CHECK_UNAVAILABLE', message: 'Chưa kiểm tra được loại ảnh — KTV xác nhận đây là ảnh siêu âm tim.' });
            } else if (model.imageType !== 'ECHOCARDIOGRAM' && model.confidence >= 0.5) {
                const message = `Mô hình phân loại ảnh cho rằng đây không phải ảnh siêu âm tim (độ tin cậy ${Math.round(model.confidence * 100)}%).`;
                throw new UnprocessableEntityException({
                    statusCode: 422, error: 'ECHO_IMAGE_REJECTED', code: 'CLASSIFIER_REJECTED', message,
                    issues: [{ severity: 'error', code: 'CLASSIFIER_REJECTED', message }],
                });
            } else if (model.imageType !== 'ECHOCARDIOGRAM') {
                warnings.push({ severity: 'warning', code: 'MODEL_CHECK_UNCERTAIN', message: 'Mô hình không chắc đây là ảnh siêu âm tim — KTV xác nhận bằng mắt.' });
            }
        }

        let fileUrl: string;
        if (file) {
            const fileSha256 = createHash('sha256').update(file.buffer).digest('hex');
            const existingAttachment = await this.prisma.diagnosticResultAttachment.findFirst({
                where: {
                    fileType: dto.fileType,
                    metadata: { path: ['sha256'], equals: fileSha256 },
                },
                select: { fileUrl: true },
                orderBy: { uploadedAt: 'desc' },
            });
            const reusableUrl =
                existingAttachment?.fileUrl && (await minioClient.statObject(BUCKET_NAME, existingAttachment.fileUrl))
                    ? existingAttachment.fileUrl
                    : null;
            fileUrl = reusableUrl ?? (await uploadDiagnosticFile(file, `diagnostic-attachments/${resultId}`)).objectName;
            metadata =
                metadata && typeof metadata === 'object' && !Array.isArray(metadata)
                    ? { ...(metadata as Record<string, Prisma.InputJsonValue>), sha256: fileSha256 }
                    : { sha256: fileSha256 };
        } else if (dto.fileUrl) {
            fileUrl = dto.fileUrl;
        } else {
            throw new BadRequestException('Phải cung cấp tệp đính kèm (file) hoặc fileUrl có sẵn.');
        }

        const attachment = await this.prisma.$transaction(async (tx) => {
            const row = await tx.diagnosticResultAttachment.create({
                data: {
                    resultId,
                    fileType: dto.fileType,
                    attachmentRole: dto.attachmentRole ?? 'primary',
                    fileUrl,
                    mimeType: file?.mimetype ?? dto.mimeType,
                    sizeBytes: file ? BigInt(file.size) : undefined,
                    description: dto.description,
                    metadata,
                    capturedAt: dto.capturedAt ? new Date(dto.capturedAt) : undefined,
                    uploadedByUserId,
                    uploadedAt: new Date(),
                },
            });
            await tx.diagnosticResult.update({ where: { resultId }, data: this.clearCompletionData() });
            return row;
        });

        this.logger.log(`Đã đính kèm tệp ${attachment.attachmentId} vào kết quả ${resultId}`);
        return { ...attachment, warnings };
    }

    /**
     * COMPLETE (KTV bấm "Hoàn tất/Lưu"): kiểm đủ dữ liệu theo resultKind rồi đóng dấu completedAt. CHƯA hoàn tất task — phải ký
     * (POST /lab-results/:id/sign) mới chốt. Chỉ số (gồm máu): cần ít nhất một giá trị. Hình ảnh: có hình hoặc noImageReason. Chỉ LAB_STAFF.
     */
    async completeResult(resultId: string, dto: CompleteLabResultDto, userId: string) {
        await this.actorRoleService.assertActorRole(userId, [ACTOR_ROLE.LAB_STAFF]);

        const result = await this.prisma.diagnosticResult.findUnique({
            where: { resultId },
            include: {
                values: { select: { resultValueId: true } },
                attachments: { select: { fileType: true } },
                task: { include: { orderItem: { include: { service: true } } } },
            },
        });
        if (!result) throw new NotFoundException(`Không tìm thấy kết quả ${resultId}`);
        this.assertEditable(result);
        if (result.completedAt) return this.getById(resultId); // idempotent

        const service = result.task.orderItem.service;
        const hasNarrative = this.hasText(result.findings) || this.hasText(result.overallConclusion);

        if (service.resultKind === 'parametric') {
            if (result.values.length === 0) throw new BadRequestException('Chưa có chỉ số nào để Complete.');
        } else if (service.resultKind === 'image_report') {
            if (!hasNarrative) throw new BadRequestException('Báo cáo hình ảnh cần có mô tả hoặc kết luận trước khi Complete.');
            const hasImage = result.attachments.some((a) => IMAGE_FILE_TYPES.includes(a.fileType));
            const reason = dto.noImageReason?.trim();
            if (service.modality === 'xray' && !hasImage) {
                throw new BadRequestException('X-quang bắt buộc có ảnh đã xác thực (POST /lab-tasks/:id/xray-scan) — không thể Complete bằng lý do không có hình.');
            }
            if (!hasImage && !reason) {
                throw new BadRequestException(
                    `Chưa có hình ảnh (dicom/image/video) cho '${service.serviceName}'. Hãy tải hình lên (POST /lab-results/:id/attachments) hoặc nêu lý do trong noImageReason.`,
                );
            }
            if (!hasImage && reason) {
                const note = `[Không có hình ảnh đính kèm: ${reason}]`;
                await this.prisma.diagnosticResult.update({
                    where: { resultId },
                    data: { findings: result.findings ? `${result.findings}\n${note}` : note },
                });
            }
        } else if (service.resultKind === 'waveform' && !hasNarrative) {
            const recordings = await this.prisma.ecgRecording.count({ where: { taskId: result.taskId, status: 'completed' } });
            if (recordings === 0) throw new BadRequestException('Kết quả ECG cần mô tả/kết luận hoặc bản ghi ECG đã hoàn tất trước khi Complete.');
        }

        await this.prisma.diagnosticResult.update({ where: { resultId }, data: { completedAt: new Date(), completedByUserId: userId } });
        this.logger.log(`KTV ${userId} đã Complete kết quả ${resultId} — chờ ký số`);
        return this.getById(resultId);
    }

    private registerSignFailure(userId: string) {
        const now = Date.now();
        const cur = this.signFailures.get(userId);
        if (!cur || now - cur.first > SIGN_FAILURE_WINDOW_MS) this.signFailures.set(userId, { count: 1, first: now });
        else cur.count++;
    }

    /**
     * KÝ SỐ: KTV (đúng người đã Complete) nhập lại mật khẩu -> so khớp bcrypt hash (như ký đơn thuốc) -> chốt:
     * signedAt + signatureHash, resultStatus 'final', task 'completed', tính lại Order/Encounter (Lab completion khi mọi kết quả đã ký).
     */
    async signResult(resultId: string, dto: SignLabResultDto, userId: string) {
        await this.actorRoleService.assertActorRole(userId, [ACTOR_ROLE.LAB_STAFF]);
        if (!dto?.password) throw new UnauthorizedException('Vui lòng nhập mật khẩu để xác nhận ký kết quả');

        const fails = this.signFailures.get(userId);
        if (fails && Date.now() - fails.first <= SIGN_FAILURE_WINDOW_MS && fails.count >= SIGN_MAX_FAILURES) {
            throw new HttpException('Nhập sai mật khẩu ký quá nhiều lần. Thử lại sau ít phút.', HttpStatus.TOO_MANY_REQUESTS);
        }
        const account = await this.prisma.user.findUnique({ where: { userId }, select: { passwordHash: true } });
        if (!account?.passwordHash || !(await bcrypt.compare(dto.password, account.passwordHash))) {
            this.registerSignFailure(userId);
            this.logger.warn(`Ký kết quả ${resultId} thất bại: sai mật khẩu (user ${userId})`);
            throw new UnauthorizedException('Mật khẩu xác nhận không chính xác');
        }
        this.signFailures.delete(userId);

        // Tự động sinh 3 ảnh sóng ECG (Lead I, Lead II, Lead I+II) nếu là ca ECG và chưa có ảnh đính kèm
        await this.attachAutoEcgImagesIfNeeded(resultId, userId);

        const result = await this.prisma.diagnosticResult.findUnique({
            where: { resultId },
            include: { values: { include: { parameter: true } }, attachments: true, task: true },
        });
        if (!result) throw new NotFoundException(`Không tìm thấy kết quả ${resultId}`);
        this.assertEditable(result);
        if (!result.completedAt) throw new BadRequestException('Kết quả chưa được Complete. Hãy bấm Complete trước khi ký.');
        if (result.completedByUserId !== userId) throw new ForbiddenException('Chỉ kỹ thuật viên đã Complete kết quả này mới được ký.');

        const signatureHash = this.computeContentHash(result);
        const now = new Date();
        const { becameAwaitingReview } = await this.prisma.$transaction(async (tx) => {
            // CAS: chỉ ký nếu nội dung chưa bị sửa kể từ lúc đọc (updatedAt) và vẫn đang ở trạng thái Complete, chưa ký.
            const upd = await tx.diagnosticResult.updateMany({
                where: { resultId, signedAt: null, completedAt: { not: null }, updatedAt: result.updatedAt },
                data: { signedAt: now, signedByUserId: userId, signatureHash, resultStatus: 'final', resultedAt: now },
            });
            if (upd.count !== 1) throw new ConflictException('Kết quả vừa bị thay đổi hoặc đã được ký. Tải lại và thử lại.');
            await this.labTaskService.markCompleted(result.taskId, tx);
            const snapshot = await this.progress.recomputeForTask(result.taskId, tx);
            return { becameAwaitingReview: snapshot?.encounterBecameAwaitingReview ?? false };
        });

        this.eventEmitter.emit(LAB_RESULT_SUBMITTED_EVENT, new LabResultSubmittedEvent(resultId, becameAwaitingReview));
        this.logger.log(`KTV ${userId} đã KÝ kết quả ${resultId} (hash ${signatureHash.slice(0, 12)}…)${becameAwaitingReview ? ' — encounter vào awaiting_review' : ''}`);
        return this.getById(resultId);
    }

    /**
     * Tự động đọc bản ghi ECG mới nhất của task (csv/json/npy) -> vẽ 3 ảnh PNG (Lead I, Lead II, Lead I + II,
     * không vẽ vùng anomaly AI) -> tải lên storage và gắn vào DiagnosticResultAttachment trước khi ký số chốt hash.
     */
    private async attachAutoEcgImagesIfNeeded(resultId: string, userId: string): Promise<void> {
        if (!this.ecgStorage) return;
        try {
            const current = await this.prisma.diagnosticResult.findUnique({
                where: { resultId },
                select: {
                    taskId: true,
                    attachments: { select: { attachmentId: true } },
                    task: { select: { orderItem: { select: { service: { select: { modality: true } } } } } },
                },
            });
            if (!current || current.task.orderItem.service.modality !== 'ecg' || current.attachments.length > 0) {
                return;
            }

            const rec = await this.prisma.ecgRecording.findFirst({
                where: { taskId: current.taskId, status: 'completed', signalFileUrl: { not: null } },
                orderBy: { createdAt: 'desc' },
                select: { sampleRateHz: true, numLeads: true, leadNames: true, signalFormat: true, signalFileUrl: true },
            });
            if (!rec?.signalFileUrl || !isStreamableFormat(rec.signalFormat)) return;

            const raw = await this.ecgStorage.get(rec.signalFileUrl);
            const parsed = parseEcgSignal(rec.signalFormat, raw, { leadNames: rec.leadNames, numLeads: rec.numLeads });
            const images = await buildEcgLeadWaveformImages({
                leadNames: parsed.leadNames,
                leads: parsed.leads,
                sampleRateHz: rec.sampleRateHz,
            });
            if (images.length === 0) return;

            const now = new Date();
            const uploaded = await Promise.all(
                images.map(async (img) => {
                    const fakeFile = {
                        buffer: img.buffer,
                        originalname: img.fileName,
                        mimetype: 'image/png',
                        size: img.buffer.length,
                    } as Express.Multer.File;
                    const { objectName } = await uploadDiagnosticFile(fakeFile, 'diagnostic-results');
                    return {
                        resultId,
                        fileType: 'image',
                        fileUrl: objectName,
                        attachmentRole: img.attachmentRole,
                        uploadedByUserId: userId,
                        uploadedAt: now,
                    };
                }),
            );

            await this.prisma.diagnosticResultAttachment.createMany({ data: uploaded });
            this.logger.log(`Đã tự động tạo & đính kèm ${uploaded.length} ảnh sóng ECG cho kết quả ${resultId}.`);
        } catch (err) {
            this.logger.warn(`Không thể tự động tạo ảnh ECG cho kết quả ${resultId}: ${(err as Error).message}`);
        }
    }

    /** Kiểm tra toàn vẹn chữ ký: băm lại nội dung hiện tại và so với signatureHash lúc ký. */
    async verifySignature(resultId: string, actingUserId: string) {
        await this.actorRoleService.assertActorRole(actingUserId, [ACTOR_ROLE.LAB_STAFF, ACTOR_ROLE.DOCTOR, ACTOR_ROLE.ADMIN]);
        const result = await this.prisma.diagnosticResult.findUnique({
            where: { resultId },
            include: { values: { include: { parameter: true } }, attachments: true },
        });
        if (!result) throw new NotFoundException(`Không tìm thấy kết quả ${resultId}`);
        if (!result.signedAt || !result.signatureHash) return { signed: false, valid: null, signedAt: null, signedByUserId: null };
        const current = this.computeContentHash(result);
        return { signed: true, valid: current === result.signatureHash, signedAt: result.signedAt, signedByUserId: result.signedByUserId };
    }

    /** Danh sách tệp đính kèm kèm presigned URL ngắn hạn. Chỉ LAB_STAFF / DOCTOR. */
    async listAttachments(resultId: string, actingUserId: string) {
        await this.actorRoleService.assertActorRole(actingUserId, [ACTOR_ROLE.LAB_STAFF, ACTOR_ROLE.DOCTOR]);

        const rows = await this.prisma.diagnosticResultAttachment.findMany({
            where: { resultId },
            orderBy: { uploadedAt: 'asc' },
        });
        this.logger.log(`User ${actingUserId} truy cập ${rows.length} tệp của kết quả ${resultId}`);
        return Promise.all(rows.map((row) => this.withAccessUrl(row)));
    }

    /** Presigned URL cho 1 tệp. Chỉ LAB_STAFF / DOCTOR. */
    async getAttachmentAccessUrl(attachmentId: string, actingUserId: string) {
        await this.actorRoleService.assertActorRole(actingUserId, [ACTOR_ROLE.LAB_STAFF, ACTOR_ROLE.DOCTOR]);

        const row = await this.prisma.diagnosticResultAttachment.findUnique({ where: { attachmentId } });
        if (!row) {
            throw new NotFoundException(`Không tìm thấy tệp đính kèm ${attachmentId}`);
        }
        this.logger.log(`User ${actingUserId} truy cập tệp ${attachmentId} (kết quả ${row.resultId})`);
        return this.withAccessUrl(row);
    }

    /** Xoá 1 tệp đính kèm (để KTV thay thế tệp tải nhầm). Chỉ LAB_STAFF. */
    async deleteAttachment(attachmentId: string, actingUserId: string) {
        await this.actorRoleService.assertActorRole(actingUserId, [ACTOR_ROLE.LAB_STAFF]);

        const row = await this.prisma.diagnosticResultAttachment.findUnique({ where: { attachmentId } });
        if (!row) {
            throw new NotFoundException(`Không tìm thấy tệp đính kèm ${attachmentId}`);
        }

        const parent = await this.prisma.diagnosticResult.findUnique({ where: { resultId: row.resultId }, include: { task: { select: { status: true } } } });
        if (parent) this.assertEditable(parent);
        await this.prisma.$transaction([
            this.prisma.diagnosticResultAttachment.delete({ where: { attachmentId } }),
            this.prisma.diagnosticResult.update({ where: { resultId: row.resultId }, data: this.clearCompletionData() }),
        ]);
        this.logger.log(`User ${actingUserId} đã xoá tệp đính kèm ${attachmentId} (kết quả ${row.resultId})`);
        return { deleted: true, attachmentId, resultId: row.resultId };
    }

    private async withAccessUrl<T extends { fileUrl: string }>(row: T) {
        const external = isExternalUrl(row.fileUrl);
        return {
            ...row,
            accessUrl: external ? row.fileUrl : await presignDiagnosticFile(row.fileUrl),
            accessUrlExpiresInSeconds: external ? null : DIAGNOSTIC_URL_EXPIRY_SECONDS,
        };
    }
}