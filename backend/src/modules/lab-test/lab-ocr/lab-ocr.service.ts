import { ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { ActorRoleService } from '../../identity-access/user/actor-role.service';
import { ACTOR_ROLE } from '../../../common/constants/actor-role.constant';
import { LabTaskService } from '../lab-task-intake/lab-task.service';
import { ResultThresholdResolver } from '../lab-reference-range/result-threshold.resolver';
import { RuleBasedLabDetector } from '../lab-anomaly/detectors/rule-based.detector';
import { uploadDiagnosticFile } from '../lab-result-entry/diagnostic-upload.config';
import { LabOcrEngine } from './ocr-engine.port';
import { prepareLabSheetImage } from './lab-image.util';
import { parseBloodLabSheet } from './blood-lab-sheet.parser';
import { NormalBand, ValidationResult, validateBloodLabSheet } from './blood-lab-sheet.validator';
import { BBox } from './lab-ocr.types';
import { BLOOD_PARAM_SPECS } from './blood-parameter.catalog';

const scaleBox = (b: BBox, k: number): BBox => ({ x0: Math.round(b.x0 * k), y0: Math.round(b.y0 * k), x1: Math.round(b.x1 * k), y1: Math.round(b.y1 * k) });

/**
 * OCR phiếu xét nghiệm máu: ảnh -> (kiểm ảnh) -> OCR -> parser (khoanh vùng bảng) -> VALIDATOR backend -> trả field cho FE.
 * Kết quả OCR chỉ là BẢN NHÁP gợi ý: dữ liệu chính thức chỉ được tạo khi KTV gọi POST /lab-tasks/:id/results (validate lại ở đó),
 * sau đó Complete và ký. Mỗi lần quét (đạt/không đạt) được ghi LabOcrScan để truy vết; ảnh chỉ lưu kho khi ĐẠT (ảnh không phải
 * phiếu y tế thì không lưu).
 */
@Injectable()
export class LabOcrService {
    private readonly logger = new Logger(LabOcrService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly actorRoleService: ActorRoleService,
        private readonly labTaskService: LabTaskService,
        private readonly engine: LabOcrEngine,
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

        // 1) kiểm + tiền xử lý ảnh (lỗi -> 400 trước khi tốn CPU OCR)
        const img = await prepareLabSheetImage(file.buffer);

        // 2) OCR
        const doc = await this.engine.recognize(img.processed, { psm: 3 });
        doc.width = img.processedWidth;
        doc.height = img.processedHeight;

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

        // 4) parse + validate (backend không tin OCR)
        const g = patient.gender === 'male' || patient.gender === 'female' ? patient.gender : null;
        let parsed = parseBloodLabSheet(doc, { patientGender: g });
        // Lần đọc thứ 2 (PSM 6: coi trang là 1 khối chữ — giữ nguyên hàng của bảng) khi lần 1 thiếu nhiều chỉ số; hợp nhất theo chỉ số,
        // ưu tiên kết quả lần 1. Mỗi chỉ số vẫn qua validator như bình thường.
        if (parsed.fields.length < Math.ceil(params.length * 0.85) && parsed.keywordsFound.length >= 2) {
            const doc2 = await this.engine.recognize(img.processed, { psm: 6 });
            doc2.width = img.processedWidth;
            doc2.height = img.processedHeight;
            const parsed2 = parseBloodLabSheet(doc2, { patientGender: g });
            const have = new Set(parsed.fields.map((f) => f.parameterCode));
            const extra = parsed2.fields.filter((f) => !have.has(f.parameterCode));
            if (extra.length > 0) {
                this.logger.log(`OCR lượt 2 (PSM 6) bổ sung ${extra.length} chỉ số: ${extra.map((f) => f.parameterCode).join(',')}`);
                parsed = { ...parsed, fields: [...parsed.fields, ...extra].sort((a, b) => a.bbox.y0 - b.bbox.y0) };
            }
            if (!parsed.patient.name && parsed2.patient.name) parsed = { ...parsed, patient: { ...parsed.patient, name: parsed2.patient.name } };
            if (!parsed.patient.dateOfBirthYear && parsed2.patient.dateOfBirthYear) parsed = { ...parsed, patient: { ...parsed.patient, dateOfBirthYear: parsed2.patient.dateOfBirthYear, dateOfBirthFull: parsed2.patient.dateOfBirthFull } };
            if (!parsed.sheetDate && parsed2.sheetDate) parsed = { ...parsed, sheetDate: parsed2.sheetDate };
        }
        const duplicate = await this.prisma.labOcrScan.findFirst({
            where: { imageSha256: img.sha256, status: 'accepted', scanKind: 'blood_sheet', taskId: { not: taskId } },
            select: { scanId: true },
        });
        const validation = validateBloodLabSheet(parsed, {
            patient: { fullName: patient.fullName, dateOfBirth: patient.dateOfBirth, gender: patient.gender },
            orderedAt: task.orderItem.order.orderedAt,
            now,
            normalBands,
            ocrAvgConfidence: doc.avgConfidence,
            imageUsedByOtherTask: !!duplicate,
        });

        // chỉ giữ các field có trong danh mục ĐANG HOẠT ĐỘNG của dịch vụ (phòng khi seed đã bỏ chỉ số)
        const activeFields = validation.fields.filter((f) => paramByCode.has(f.parameterCode));

        if (!validation.accepted) {
            await this.prisma.labOcrScan.create({
                data: {
                    taskId, uploadedByUserId: userId, imageObjectName: '-', imageSha256: img.sha256, status: 'rejected',
                    rejectReason: (validation.rejectMessage ?? validation.rejectCode ?? '').slice(0, 255),
                    avgConfidence: Number(doc.avgConfidence.toFixed(2)),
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

        // 5) preview cảnh báo realtime cho từng field (cùng ngưỡng detector)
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
                    f.issues.push({ severity: 'warning', code: 'THRESHOLD_GAP', parameterCode: f.parameterCode, message: `Giá trị ${f.valueNumeric} rơi vào khe hở giữa 2 dải ngưỡng — hệ thống sẽ KHÔNG tự cảnh báo, bác sĩ cần tự đánh giá.` });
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
                bbox: scaleBox(f.bbox, img.scale),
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

        // 6) lưu ảnh + scan (chỉ khi ĐẠT)
        const stored = await uploadDiagnosticFile(
            { ...file, buffer: file.buffer, originalname: file.originalname || 'sheet.jpg' } as Express.Multer.File,
            `lab-ocr/${taskId}`,
        );
        const issues = validation.issues;
        const scan = await this.prisma.labOcrScan.create({
            data: {
                taskId, uploadedByUserId: userId, imageObjectName: stored.objectName, imageSha256: img.sha256, scanKind: 'blood_sheet', status: 'accepted',
                avgConfidence: Number(doc.avgConfidence.toFixed(2)),
                rawText: doc.text.slice(0, 20000),
                extracted: fields.map((f) => ({ parameterCode: f.parameterCode, status: f.status, valueNumeric: f.valueNumeric, source: f.source })) as unknown as object,
                issues: issues as unknown as object,
            },
        });

        this.logger.log(`OCR đạt task ${taskId}: ${filledCodes.size}/${params.length} chỉ số, ${fields.filter((f) => f.status !== 'ok').length} cần xem lại`);

        return {
            scanId: scan.scanId,
            status: 'accepted' as const,
            image: { width: img.originalWidth, height: img.originalHeight, sha256: img.sha256, sharpness: img.sharpness },
            document: { isLabSheet: true, keywordsFound: parsed.keywordsFound, recognizedCount: validation.recognizedCount, avgConfidence: Math.round(doc.avgConfidence) },
            patientCheck: validation.patientCheck,
            sheetDate: validation.sheetDate,
            regions: {
                header: parsed.regions.header ? scaleBox(parsed.regions.header, img.scale) : null,
                table: parsed.regions.table ? scaleBox(parsed.regions.table, img.scale) : null,
            },
            fields,
            missingParameters,
            ignoredLines: parsed.ignoredLines.slice(0, 20),
            unmatchedLines: parsed.unmatchedLines.slice(0, 20),
            issues,
        };
    }

    /** Dùng khi lưu kết quả có ocrScanId: scan phải của đúng task, đúng loại (phiếu máu / X-quang), đã đạt và chưa bị thay thế. */
    async getAcceptedScan(scanId: string, taskId: string, kind: 'blood_sheet' | 'chest_xray' = 'blood_sheet') {
        const scan = await this.prisma.labOcrScan.findUnique({ where: { scanId } });
        if (!scan || scan.taskId !== taskId) throw new NotFoundException('Không tìm thấy lần quét OCR của nhiệm vụ này.');
        if (scan.scanKind !== kind) throw new BadRequestException(`Lần quét này thuộc loại '${scan.scanKind}', không phải '${kind}'.`);
        if (scan.status !== 'accepted') throw new BadRequestException('Lần quét này không đạt hoặc đã bị thay bằng lần quét mới, không thể đính kèm.');
        return scan;
    }
}

export type LabOcrScanResponse = Awaited<ReturnType<LabOcrService['scan']>>;
export type { ValidationResult };
