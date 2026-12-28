import { ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { ActorRoleService } from '../../identity-access/user/actor-role.service';
import { ACTOR_ROLE } from '../../../common/constants/actor-role.constant';
import { LabTaskService } from '../lab-task-intake/lab-task.service';
import { ResultThresholdResolver } from '../lab-reference-range/result-threshold.resolver';
import { RuleBasedLabDetector } from '../lab-anomaly/detectors/rule-based.detector';
import { uploadDiagnosticFile } from '../lab-result-entry/diagnostic-upload.config';
import { prepareLabSheetImage } from './lab-image.util';
import { NormalBand, ValidationResult, checkPatient } from './blood-lab-sheet.validator';
import { prepareHeader, prepareTable } from './pipeline/step1-prepare.client';
import { readHeader } from './pipeline/step1-header.validator';
import { extractLocalRows } from './pipeline/step3-local.extractor';
import { checkClinical, toOriginalBox, toParsedSheet } from './pipeline/step4-clinical.check';
import { BBox, ScanIssue } from './lab-ocr.types';
import { BLOOD_PARAM_SPECS } from './blood-parameter.catalog';

/**
 * Điều phối: B1 tiền xử lý + đối chiếu header -> B2 OCR cục bộ -> B3 parse bảng -> B4 hậu kiểm + alert -> lưu (như cũ).
 * Kết quả vẫn chỉ là BẢN NHÁP cho KTV xác nhận.
 */
@Injectable()
export class LabOcrService {
    private readonly logger = new Logger(LabOcrService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly actorRoleService: ActorRoleService,
        private readonly labTaskService: LabTaskService,
        private readonly thresholdResolver: ResultThresholdResolver,
        private readonly detector: RuleBasedLabDetector,
    ) {}

    async scan(taskId: string, file: Express.Multer.File | undefined, userId: string) {
        await this.actorRoleService.assertActorRole(userId, [ACTOR_ROLE.LAB_STAFF]);
        if (!file?.buffer?.length) throw new BadRequestException('Thiếu ảnh phiếu xét nghiệm (field "file").');

        await this.labTaskService.assertReadyForResultEntry(taskId);
        const task = await this.prisma.diagnosticTask.findUniqueOrThrow({
            where: { taskId },
            include: {
                result: { select: { resultId: true, signedAt: true } },
                orderItem: { include: { service: true, order: { include: { encounter: { include: { patient: true } } } } } },
            },
        });
        const service = task.orderItem.service;
        if (service.modality !== 'blood_test') {
            throw new BadRequestException('OCR phiếu chỉ áp dụng cho xét nghiệm máu (modality blood_test).');
        }
        if (task.result?.signedAt) {
            throw new ConflictException('Kết quả của nhiệm vụ này đã được ký, không thể quét/nhập lại.');
        }
        const patient = task.orderItem.order.encounter.patient;

        // kiểm ảnh (mờ/quá nhỏ/hỏng) và lấy sha256
        const img = await prepareLabSheetImage(file.buffer);

        // PHA 1: xoay, làm rõ ảnh và OCR CHỈ phần header (nhanh) — đối chiếu bệnh nhân TRƯỚC khi quét nội dung
        const phase1 = await prepareHeader(file.buffer);
        const expectedYear = patient.dateOfBirth ? patient.dateOfBirth.getUTCFullYear() : null;
        const rejectMismatch = async (headerIssues: ScanIssue[], headerCheck: unknown): Promise<never> => {
            const message = 'Thông tin bệnh nhân trên phiếu KHÔNG khớp hồ sơ của chỉ định này.';
            await this.prisma.labOcrScan.create({
                data: {
                    taskId, uploadedByUserId: userId, imageObjectName: '-', imageSha256: img.sha256, status: 'rejected',
                    rejectReason: message, issues: headerIssues as unknown as object,
                },
            });
            throw new UnprocessableEntityException({ statusCode: 422, error: 'LAB_SHEET_REJECTED', code: 'PATIENT_MISMATCH', message, issues: headerIssues, patientCheck: headerCheck });
        };
        let header = readHeader(phase1.headerLines, new Date(), expectedYear);
        let headerIssues: ScanIssue[] = [];
        let { mismatch, ...headerCheck } = checkPatient({ patient: header }, { patient }, headerIssues);
        if (mismatch) await rejectMismatch(headerIssues, headerCheck); // dừng ngay, KHÔNG tốn thời gian OCR phần còn lại

        // PHA 2 (chỉ khi header hợp lệ): OCR phần còn lại, dùng lại ảnh đã xử lý ở pha 1
        const sheet = await prepareTable(phase1.sessionId, file.buffer);

        // Header ngắn/lệch bố cục: pha 1 không đọc được họ tên/năm sinh -> thử lại trên toàn bộ phần phía trên bảng
        if (headerCheck.status === 'unverified') {
            header = readHeader([...phase1.headerLines, ...sheet.headerLines], new Date(), expectedYear);
            headerIssues = [];
            ({ mismatch, ...headerCheck } = checkPatient({ patient: header }, { patient }, headerIssues));
            if (mismatch) await rejectMismatch(headerIssues, headerCheck);
        }

        // BƯỚC 3: ghép các ô OCR cùng hàng và phân tích bảng hoàn toàn cục bộ
        const rows = extractLocalRows(sheet.tableLines);
        const localLines = [...sheet.headerLines, ...sheet.tableLines];
        const avgConfidence = localLines.length ? localLines.reduce((n, l) => n + l.confidence, 0) / localLines.length : 0;

        // 3) tham số đang hoạt động + dải bình thường theo tuổi/giới của bệnh nhân
        const params = await this.prisma.resultParameter.findMany({
            where: { serviceId: service.serviceId, isActive: true },
            orderBy: { displayOrder: 'asc' },
        });
        const paramByCode = new Map(params.map((p) => [p.parameterCode, p]));
        const now = new Date();
        const age = patient.dateOfBirth ? this.thresholdResolver.calculateAge(patient.dateOfBirth, now) : null;
        const normalBands = new Map<string, NormalBand>();
        for (const p of params) {
            const rows = await this.thresholdResolver.findApplicableRows(p.parameterId, age, patient.gender, now);
            const normal = rows.find((r) => r.riskLevel === 'normal');
            if (normal) normalBands.set(p.parameterCode, { min: normal.rangeMin !== null ? Number(normal.rangeMin) : null, max: normal.rangeMax !== null ? Number(normal.rangeMax) : null });
        }

        // BƯỚC 4.1: đối chiếu với OCR cục bộ + quy đổi + khoảng sinh lý
        const recordGender = patient.gender === 'male' || patient.gender === 'female' ? patient.gender : null;
        const { parsed, unconfirmed } = toParsedSheet(rows, header, sheet.headerLines, sheet.tableLines, recordGender);
        const validation = checkClinical(parsed, unconfirmed, {
            patient: { fullName: patient.fullName, dateOfBirth: patient.dateOfBirth, gender: patient.gender },
            normalBands,
            ocrAvgConfidence: avgConfidence,
            imageUsedByOtherTask: await this.isImageUsedByOtherTask(img.sha256, taskId),
        });
        // chỉ giữ các field có trong danh mục ĐANG HOẠT ĐỘNG của dịch vụ (phòng khi seed đã bỏ chỉ số)
        const activeFields = validation.fields.filter((f) => paramByCode.has(f.parameterCode));

        if (!validation.accepted) {
            await this.prisma.labOcrScan.create({
                data: {
                    taskId, uploadedByUserId: userId, imageObjectName: '-', imageSha256: img.sha256, status: 'rejected',
                    rejectReason: (validation.rejectMessage ?? validation.rejectCode ?? '').slice(0, 255),
                    avgConfidence: Number(avgConfidence.toFixed(2)),
                    issues: validation.issues as unknown as object,
                },
            });
            this.logger.warn(`OCR từ chối (${validation.rejectCode}) cho task ${taskId}`);
            throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'LAB_SHEET_REJECTED',
                code: validation.rejectCode,
                message: validation.rejectMessage,
                issues: validation.issues,
                patientCheck: validation.patientCheck,
            });
        }

        // BƯỚC 4.2: alert flag theo ngưỡng hệ thống — preview cảnh báo realtime cho từng field (cùng ngưỡng detector)
        const fields: Array<{
            parameterId: string; parameterCode: string; parameterName: string; status: string; valueNumeric: number | null; unit: string;
            suggestedValue: number | null; confidence: number; bbox: BBox; source: unknown; sheetFlag: 'H' | 'L' | null; referenceOnSheet: unknown;
            alert: { isAbnormal: boolean; riskLevel: string | null; expectedMin: number | null; expectedMax: number | null; reason: string } | null;
            issues: unknown[];
        }> = [];
        for (const f of activeFields) {
            const p = paramByCode.get(f.parameterCode)!;
            let alert: { isAbnormal: boolean; riskLevel: string | null; expectedMin: number | null; expectedMax: number | null; reason: string } | null = null;
            if (f.valueNumeric !== null) {
                const pv = await this.detector.previewNumeric({
                    parameterId: p.parameterId, parameterName: p.parameterName, unit: p.unit, value: f.valueNumeric, age, gender: patient.gender, at: now,
                });
                alert = { isAbnormal: pv.isAbnormal, riskLevel: pv.riskLevel, expectedMin: pv.expectedMin, expectedMax: pv.expectedMax, reason: pv.reason };
                if (pv.noMatchingBand) {
                    f.issues.push({ severity: 'warning', code: 'THRESHOLD_GAP', parameterCode: f.parameterCode, message: `Giá trị ${f.valueNumeric} không khớp dải ngưỡng áp dụng nên chưa thể xác định bình thường hay bất thường.` });
                    if (f.status === 'ok') f.status = 'needs_review';
                }
            }
            fields.push({
                parameterId: p.parameterId,
                parameterCode: f.parameterCode,
                parameterName: p.parameterName,
                status: f.status,
                valueNumeric: f.valueNumeric,
                unit: p.unit ?? f.unit,
                suggestedValue: f.suggestedValue,
                confidence: f.confidence,
                bbox: toOriginalBox(f.bbox, sheet.toOriginal),
                source: f.source,
                sheetFlag: f.sheetFlag,
                referenceOnSheet: f.referenceOnSheet,
                alert,
                issues: f.issues,
            });
        }

        const filledCodes = new Set(fields.filter((f) => f.valueNumeric !== null).map((f) => f.parameterCode));
        const missingParameters = params
            .filter((p) => !filledCodes.has(p.parameterCode) && BLOOD_PARAM_SPECS.some((s) => s.code === p.parameterCode))
            .map((p) => ({ parameterId: p.parameterId, parameterCode: p.parameterCode, parameterName: p.parameterName, unit: p.unit }));

        // lưu ảnh (S3/MinIO) hoặc tái sử dụng địa chỉ ảnh cũ cùng sha256 nếu đã tồn tại + lưu scan (chỉ khi ĐẠT)
        const existingStored = await this.prisma.labOcrScan.findFirst({
            where: { imageSha256: img.sha256, scanKind: 'blood_sheet', status: 'accepted', imageObjectName: { not: '-' } },
            select: { imageObjectName: true },
            orderBy: { createdAt: 'desc' },
        });
        const imageObjectName =
            existingStored?.imageObjectName ??
            (
                await uploadDiagnosticFile(
                    { ...file, buffer: file.buffer, originalname: file.originalname || 'sheet.jpg' } as Express.Multer.File,
                    `lab-ocr/${taskId}`,
                )
            ).objectName;
        const issues = validation.issues;
        const scan = await this.prisma.labOcrScan.create({
            data: {
                taskId, uploadedByUserId: userId, imageObjectName, imageSha256: img.sha256, scanKind: 'blood_sheet', status: 'accepted',
                avgConfidence: Number(avgConfidence.toFixed(2)),
                rawText: sheet.tableLines.map((l) => l.text).join('\n').slice(0, 20000), // chỉ vùng bảng, không lưu header
                extracted: fields.map((f) => ({ parameterCode: f.parameterCode, status: f.status, valueNumeric: f.valueNumeric, source: f.source })) as unknown as object,
                issues: issues as unknown as object,
            },
        });

        this.logger.log(`OCR đạt task ${taskId}: ${filledCodes.size}/${params.length} chỉ số, ${fields.filter((f) => f.status !== 'ok').length} cần xem lại`);

        return {
            scanId: scan.scanId,
            status: 'accepted' as const,
            image: { width: img.originalWidth, height: img.originalHeight, sha256: img.sha256, sharpness: img.sharpness },
            document: { isLabSheet: true, keywordsFound: parsed.keywordsFound, recognizedCount: validation.recognizedCount, avgConfidence: Math.round(avgConfidence) },
            patientCheck: validation.patientCheck,
            sheetDate: validation.sheetDate,
            regions: { header: null, table: null },
            fields,
            missingParameters,
            ignoredLines: parsed.ignoredLines.slice(0, 20),
            unmatchedLines: parsed.unmatchedLines.slice(0, 20),
            issues,
        };
    }

    /** "Đã dùng" = nhiệm vụ khác (chưa huỷ) có lần quét đạt của đúng ảnh này VÀ đã lưu kết quả. */
    private async isImageUsedByOtherTask(imageSha256: string, taskId: string): Promise<boolean> {
        const used = await this.prisma.labOcrScan.findFirst({
            where: {
                imageSha256, scanKind: 'blood_sheet', status: 'accepted', taskId: { not: taskId },
                task: { status: { not: 'cancelled' }, result: { is: { resultStatus: { not: 'cancelled' } } } },
            },
            select: { scanId: true },
        });
        return !!used;
    }

    /** Dùng khi lưu kết quả có ocrScanId: scan phải của đúng task, đúng loại (phiếu máu / X-quang), đã đạt và chưa bị thay thế. */
    async getAcceptedScan(scanId: string, taskId: string, kind: 'blood_sheet' | 'chest_xray' = 'blood_sheet') {
        const scan = await this.prisma.labOcrScan.findUnique({ where: { scanId } });
        if (!scan || scan.taskId !== taskId) throw new NotFoundException('Không tìm thấy lần quét OCR của nhiệm vụ này.');
        if (scan.scanKind !== kind) throw new BadRequestException(`Lần quét này thuộc loại '${scan.scanKind}', không phải '${kind}'.`);
        if (scan.status !== 'accepted') throw new BadRequestException('Lần quét này không đạt hoặc đã bị thay bằng lần quét mới, không thể đính kèm.');
        // Kiểm lại lúc lưu: hai nhiệm vụ có thể cùng quét một ảnh trước khi bên nào lưu kết quả.
        if (kind === 'blood_sheet' && (await this.isImageUsedByOtherTask(scan.imageSha256, taskId))) {
            throw new BadRequestException('Ảnh phiếu này đã được dùng cho kết quả của một nhiệm vụ khác.');
        }
        return scan;
    }
}

export type LabOcrScanResponse = Awaited<ReturnType<LabOcrService['scan']>>;
export type { ValidationResult };
