import { BLOOD_PARAM_BY_CODE, BloodParamSpec } from './blood-parameter.catalog';
import { BBox, ParsedSheet, ParsedSheetField, ScanIssue, SheetReferenceRange } from './lab-ocr.types';
import { levenshtein, normalizeText, normalizeUnit, roundTo } from './text-normalize.util';

/**
 * Validator PHÍA BACKEND cho kết quả OCR — chạy SAU parser, TRƯỚC khi trả field về FE. Không tin OCR:
 *   1. Tài liệu: phải đúng là phiếu xét nghiệm (từ khoá + số chỉ số nhận diện được) và OCR đủ tin cậy.
 *   2. Đúng bệnh nhân: họ tên / năm sinh trên phiếu phải khớp hồ sơ (nhầm bệnh nhân là lỗi nghiêm trọng nhất).
 *   3. Đúng thời điểm: ngày phiếu cũ hơn chỉ định được chấp nhận nhưng cảnh báo và yêu cầu xem lại; ngày ở tương lai và ảnh
 *      đã dùng cho task khác bị từ chối.
 *   4. Từng chỉ số: đơn vị nhận diện được -> quy đổi về đơn vị chuẩn; nằm trong khoảng sinh lý khả dĩ; phát hiện MẤT DẤU THẬP PHÂN
 *      (OCR hay đọc "7,2" thành "72" — sai 10 lần); độ tin cậy ký tự; cờ H/L trên phiếu không mâu thuẫn với khoảng tham chiếu in
 *      trên phiếu; khoảng tham chiếu trên phiếu phải tương thích ngưỡng hệ thống sau quy đổi (bắt nhầm đơn vị).
 *   5. Chéo giữa các chỉ số mỡ máu: LDL ≤ TC, HDL ≤ TC, Friedewald (LDL ≈ TC − HDL − TG/5 khi TG < 400 mg/dL).
 * Chỉ số vi phạm mức "error" KHÔNG được điền (status 'rejected', kèm gợi ý nếu có) — KTV nhập tay. Mức "needs_review" được điền
 * nhưng đánh dấu để KTV đối chiếu với ảnh. Validator thuần hàm (không DB/IO) để unit test.
 */

export type FieldStatus = 'ok' | 'needs_review' | 'rejected';

export interface ValidatedField {
    parameterCode: string;
    status: FieldStatus;
    /** Giá trị đã quy đổi về đơn vị chuẩn; null nếu rejected. */
    valueNumeric: number | null;
    unit: string;
    source: {
        rawValueText: string;
        rawValue: number;
        rawUnit: string | null;
        conversionFactor: number | null;
        lineText: string;
    };
    sheetFlag: 'H' | 'L' | null;
    referenceOnSheet: SheetReferenceRange | null;
    confidence: number;
    bbox: BBox;
    suggestedValue: number | null;
    issues: ScanIssue[];
}

export interface PatientRecord {
    fullName: string | null;
    dateOfBirth: Date | null;
    gender: string | null;
}

export interface NormalBand {
    min: number | null;
    max: number | null;
}

export interface ValidationContext {
    patient: PatientRecord;
    /** Thời điểm chỉ định (DiagnosticOrder.orderedAt). */
    orderedAt: Date;
    now: Date;
    /** Dải "normal" của hệ thống theo tuổi/giới bệnh nhân, ĐƠN VỊ CHUẨN. Thiếu = không đối chiếu được. */
    normalBands: Map<string, NormalBand>;
    ocrAvgConfidence: number;
    imageUsedByOtherTask: boolean;
}

export type RejectCode =
    | 'NOT_LAB_SHEET'
    | 'LOW_OCR_QUALITY'
    | 'PATIENT_MISMATCH'
    | 'STALE_SHEET'
    | 'FUTURE_SHEET'
    | 'DUPLICATE_IMAGE'
    | 'NO_USABLE_FIELDS';

export interface ValidationResult {
    accepted: boolean;
    rejectCode: RejectCode | null;
    rejectMessage: string | null;
    fields: ValidatedField[];
    issues: ScanIssue[];
    patientCheck: { status: 'match' | 'mismatch' | 'unverified'; sheetName: string | null; sheetDobYear: number | null; sheetGender: string | null };
    sheetDate: string | null;
    recognizedCount: number;
}

// Ngưỡng
const MIN_KEYWORDS = 2;
const MIN_RECOGNIZED_FIELDS = 3;
const MIN_AVG_CONFIDENCE_REJECT = 40;
const WARN_AVG_CONFIDENCE = 60;
const FIELD_CONF_REVIEW = 70;
const FIELD_CONF_REJECT = 35;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

const SLIP_SENSITIVE = new Set(['HGB', 'WBC', 'GLU', 'CREA', 'NA', 'K', 'TC', 'HDLC']);

const issue = (severity: ScanIssue['severity'], code: string, message: string, parameterCode?: string): ScanIssue => ({
    severity, code, message, ...(parameterCode ? { parameterCode } : {}),
});

/** yyyy-mm-dd theo giờ Việt Nam. */
export function vnDateString(d: Date): string {
    return new Date(d.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

// ─────────────────────────── Bệnh nhân ───────────────────────────

function nameMatches(sheetNameNorm: string, patientName: string): boolean {
    const a = sheetNameNorm.split(' ').filter(Boolean);
    const b = normalizeText(patientName).replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
    if (a.length === 0 || b.length === 0) return true;
    const used = new Set<number>();
    let matched = 0;
    for (const t of a) {
        let bestIdx = -1;
        let bestDist = Infinity;
        b.forEach((u, i) => {
            if (used.has(i)) return;
            const d = levenshtein(t, u);
            if (d < bestDist) { bestDist = d; bestIdx = i; }
        });
        const tolerance = t.length >= 7 ? 2 : t.length >= 4 ? 1 : 0;
        if (bestIdx >= 0 && bestDist <= tolerance) { matched++; used.add(bestIdx); }
    }
    return matched / Math.min(a.length, b.length) >= 0.75;
}

export function checkPatient(sheet: Pick<ParsedSheet, 'patient'>, ctx: Pick<ValidationContext, 'patient'>, issues: ScanIssue[]): ValidationResult['patientCheck'] & { mismatch: boolean } {
    const { patient } = ctx;
    let verifiedAny = false;
    let mismatch = false;

    if (sheet.patient.name && patient.fullName) {
        verifiedAny = true;
        if (!nameMatches(sheet.patient.name, patient.fullName)) {
            mismatch = true;
            issues.push(issue('error', 'PATIENT_NAME_MISMATCH', `Họ tên trên phiếu ("${sheet.patient.name}") không khớp bệnh nhân của chỉ định này. Kiểm tra lại phiếu — có thể là phiếu của người khác.`));
        }
    }
    if (sheet.patient.dateOfBirthYear && patient.dateOfBirth) {
        verifiedAny = true;
        const pYear = patient.dateOfBirth.getUTCFullYear();
        if (sheet.patient.dateOfBirthYear !== pYear) {
            mismatch = true;
            issues.push(issue('error', 'PATIENT_DOB_MISMATCH', `Năm sinh trên phiếu (${sheet.patient.dateOfBirthYear}) khác hồ sơ bệnh nhân (${pYear}).`));
        } else if (sheet.patient.dateOfBirthFull) {
            const [dd, mm] = sheet.patient.dateOfBirthFull.split('/').map(Number);
            if (dd !== patient.dateOfBirth.getUTCDate() || mm !== patient.dateOfBirth.getUTCMonth() + 1) {
                mismatch = true;
                issues.push(issue('error', 'PATIENT_DOB_MISMATCH', `Ngày/tháng sinh trên phiếu (${sheet.patient.dateOfBirthFull}) khác hồ sơ bệnh nhân.`));
            }
        }
    }
    if (sheet.patient.gender && patient.gender && ['male', 'female'].includes(patient.gender) && sheet.patient.gender !== patient.gender) {
        issues.push(issue('warning', 'PATIENT_GENDER_MISMATCH', 'Giới tính trên phiếu khác hồ sơ bệnh nhân — ngưỡng cảnh báo dùng theo HỒ SƠ.'));
    }
    if (!verifiedAny) {
        issues.push(issue('warning', 'PATIENT_NOT_VERIFIED', 'Không đọc được họ tên/năm sinh trên phiếu để đối chiếu bệnh nhân — KTV tự kiểm tra bằng mắt trước khi lưu.'));
    }
    return {
        status: mismatch ? 'mismatch' : verifiedAny ? 'match' : 'unverified',
        sheetName: sheet.patient.name,
        sheetDobYear: sheet.patient.dateOfBirthYear,
        sheetGender: sheet.patient.gender,
        mismatch,
    };
}

// ─────────────────────────── Từng chỉ số ───────────────────────────

/** Giá trị ứng viên nếu OCR làm mất dấu thập phân (÷10, ÷100) — chỉ trả khi ứng viên tương thích khoảng tham chiếu. */
function suggestDecimalSlip(value: number, range: { min: number | null; max: number | null } | null, plausible: [number, number]): number | null {
    for (const shift of [10, 100]) {
        const cand = value / shift;
        if (cand < plausible[0] || cand > plausible[1]) continue;
        if (!range || (range.min === null && range.max === null)) return cand;
        const hi = range.max ?? Infinity;
        const lo = range.min ?? 0;
        if (cand >= lo * 0.3 && cand <= hi * 3) return cand;
    }
    return null;
}

function isBeyondBand(value: number, band: { min: number | null; max: number | null } | null, ratio: number): boolean {
    if (!band || band.max === null) return false;
    return value > band.max * ratio;
}

function conversionFactor(spec: BloodParamSpec, rawUnitNorm: string, f: ParsedSheetField): number | null {
    const factor = spec.units[rawUnitNorm];
    if (factor === undefined) return null;
    return factor;
}

function validateField(f: ParsedSheetField, ctx: ValidationContext): ValidatedField {
    const spec = BLOOD_PARAM_BY_CODE.get(f.parameterCode)!;
    const issues: ScanIssue[] = [];
    const base = {
        parameterCode: f.parameterCode,
        unit: spec.canonicalUnit,
        source: { rawValueText: f.rawValueText, rawValue: f.value, rawUnit: f.rawUnit, conversionFactor: null as number | null, lineText: f.lineText },
        sheetFlag: f.sheetFlag,
        referenceOnSheet: f.reference,
        confidence: Math.round(f.confidence),
        bbox: f.bbox,
        suggestedValue: null as number | null,
    };
    const reject = (code: string, message: string, suggestedValue: number | null = null): ValidatedField => ({
        ...base,
        status: 'rejected',
        valueNumeric: null,
        suggestedValue,
        issues: [...issues, issue('error', code, message, f.parameterCode)],
    });
    const band = ctx.normalBands.get(f.parameterCode) ?? null;
    let needsReview = false;
    const warn = (code: string, message: string) => {
        needsReview = true;
        issues.push(issue('warning', code, message, f.parameterCode));
    };

    // 1) độ tin cậy ký tự
    if (f.confidence < FIELD_CONF_REJECT) {
        return reject('LOW_CONFIDENCE', `Ký tự quá mờ (độ tin cậy OCR ${Math.round(f.confidence)}%), không điền tự động — nhập tay theo ảnh.`);
    }
    if (f.confidence < FIELD_CONF_REVIEW) warn('LOW_CONFIDENCE', `Độ tin cậy OCR thấp (${Math.round(f.confidence)}%) — đối chiếu với ảnh.`);

    // 2) đơn vị
    const rawUnitNorm = f.rawUnit ? normalizeUnit(f.rawUnit) : null;
    let factor: number;
    if (rawUnitNorm) {
        const fac = conversionFactor(spec, rawUnitNorm, f);
        if (fac === null) {
            return reject('UNIT_NOT_SUPPORTED', `Đơn vị "${f.rawUnit}" không được hỗ trợ cho ${spec.code} (chuẩn: ${spec.canonicalUnit}) — nhập tay để tránh quy đổi sai.`);
        }
        factor = fac;
    } else {
        const ambiguous = new Set(Object.values(spec.units)).size > 1;
        if (ambiguous) {
            const r = f.reference;
            const consistent = !!r && r.max !== null && f.value >= (r.min ?? 0) * 0.2 && f.value <= r.max * 5;
            if (!consistent) return reject('UNIT_MISSING', `Không đọc được đơn vị của ${spec.code} (có nhiều đơn vị khả dĩ) — nhập tay.`);
            warn('UNIT_MISSING', `Không đọc được đơn vị; tạm coi là đơn vị chuẩn (${spec.canonicalUnit}) vì khớp khoảng tham chiếu trên phiếu — hãy xác nhận.`);
        } else {
            warn('UNIT_MISSING', `Không đọc được đơn vị; tạm coi là ${spec.canonicalUnit}.`);
        }
        factor = 1;
    }
    base.source.conversionFactor = factor;

    // 3) giá trị bị chặn (< / >)
    if (f.censor) warn('CENSORED_VALUE', `Phiếu ghi "${f.censor}${f.value}" (ngoài giới hạn đo) — KTV xác nhận cách ghi nhận.`);

    // 4) quy đổi
    const converted = factor === 1 ? f.value : roundTo(f.value * factor, spec.decimals);

    // 5) mất dấu thập phân — kiểm tra TRƯỚC plausibility để gợi ý giá trị đúng
    const sheetRange = f.reference && f.reference.min !== null && f.reference.max !== null ? f.reference : null;
    if (SLIP_SENSITIVE.has(spec.code)) {
        const slipVsSheet = sheetRange && f.value > sheetRange.max! * 5 ? suggestDecimalSlip(f.value, sheetRange, [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) : null;
        const slipVsBand = !sheetRange && isBeyondBand(converted, band, 5) ? suggestDecimalSlip(converted, band, spec.plausible) : null;
        if (slipVsSheet !== null || slipVsBand !== null) {
            const sugSheet = slipVsSheet !== null ? slipVsSheet : null;
            const suggested = sugSheet !== null ? (factor === 1 ? sugSheet : roundTo(sugSheet * factor, spec.decimals)) : roundTo(slipVsBand!, spec.decimals + 1);
            return reject('POSSIBLE_DECIMAL_LOSS', `Giá trị ${f.rawValueText} lớn bất thường so với khoảng tham chiếu${sheetRange ? ` in trên phiếu (${sheetRange.text})` : ''} — nghi OCR làm mất dấu thập phân (có thể là ${suggested}). Đối chiếu ảnh rồi nhập tay.`, suggested);
        }
    }

    // 6) khoảng sinh lý khả dĩ
    const [pMin, pMax] = spec.plausible;
    if (!Number.isFinite(converted) || converted < pMin || converted > pMax) {
        const sug = suggestDecimalSlip(converted, band ?? null, spec.plausible);
        return reject('OUT_OF_PLAUSIBLE_RANGE', `${spec.code} = ${converted} ${spec.canonicalUnit} nằm ngoài khoảng sinh lý khả dĩ [${pMin}–${pMax}] — nhiều khả năng đọc/ghi sai.`, sug !== null ? roundTo(sug, spec.decimals + 1) : null);
    }

    // 7) cờ H/L trên phiếu mâu thuẫn khoảng tham chiếu in trên phiếu => nghi đọc sai số
    if (f.reference && !f.censor) {
        const { min, max } = f.reference;
        if (f.sheetFlag === 'H' && max !== null && f.value <= max) warn('FLAG_CONFLICT', `Phiếu đánh cờ H nhưng giá trị ${f.value} nằm trong khoảng tham chiếu in trên phiếu (${f.reference.text}) — nghi đọc sai số.`);
        if (f.sheetFlag === 'L' && min !== null && f.value >= min) warn('FLAG_CONFLICT', `Phiếu đánh cờ L nhưng giá trị ${f.value} nằm trong khoảng tham chiếu in trên phiếu (${f.reference.text}) — nghi đọc sai số.`);
    }

    // 8) khoảng tham chiếu trên phiếu phải tương thích dải bình thường của hệ thống sau quy đổi (bắt nhầm đơn vị)
    if (sheetRange && band && band.min !== null && band.max !== null) {
        const sMid = ((sheetRange.min! + sheetRange.max!) / 2) * factor;
        const bMid = (band.min + band.max) / 2;
        if (bMid > 0 && sMid > 0 && (sMid / bMid > 3 || sMid / bMid < 1 / 3)) {
            warn('REFERENCE_RANGE_INCOMPATIBLE', `Khoảng tham chiếu trên phiếu (${sheetRange.text} ${f.rawUnit ?? ''}) lệch xa ngưỡng hệ thống sau quy đổi — kiểm tra đơn vị.`);
        }
    }

    return { ...base, status: needsReview ? 'needs_review' : 'ok', valueNumeric: converted, issues };
}

// ─────────────────────────── Chéo chỉ số ───────────────────────────

function crossChecks(fields: ValidatedField[], issues: ScanIssue[]): void {
    const val = (code: string): number | null => {
        const f = fields.find((x) => x.parameterCode === code && x.status !== 'rejected');
        return f?.valueNumeric ?? null;
    };
    const review = (codes: string[], code: string, message: string) => {
        issues.push(issue('warning', code, message));
        for (const f of fields) {
            if (codes.includes(f.parameterCode) && f.status === 'ok') {
                f.status = 'needs_review';
                f.issues.push(issue('warning', code, message, f.parameterCode));
            }
        }
    };
    const off = (actual: number, expected: number, tol: number) => Math.abs(actual - expected) / expected > tol;

    const tc = val('TC'), ldl = val('LDLC'), hdl = val('HDLC'), tg = val('TG');
    if (tc && ldl && ldl > tc) review(['TC', 'LDLC'], 'LDL_GT_TC', `LDL-C (${ldl}) lớn hơn Cholesterol toàn phần (${tc}) — vô lý.`);
    if (tc && hdl && hdl > tc) review(['TC', 'HDLC'], 'HDL_GT_TC', `HDL-C (${hdl}) lớn hơn Cholesterol toàn phần (${tc}) — vô lý.`);
    if (tc && ldl && hdl && tg && tg < 400) {
        const friede = tc - hdl - tg / 5;
        if (Math.abs(ldl - friede) > Math.max(15, friede * 0.2)) {
            review(['TC', 'LDLC', 'HDLC', 'TG'], 'LIPID_FRIEDEWALD_MISMATCH', `LDL-C (${ldl}) lệch xa công thức Friedewald (TC−HDL−TG/5 = ${roundTo(friede, 0)}) — kiểm tra bộ mỡ máu.`);
        }
    }
}

// ─────────────────────────── Điểm vào ───────────────────────────

function dedupeIssues(list: ScanIssue[]): ScanIssue[] {
    const seen = new Set<string>();
    return list.filter((i) => {
        const k = `${i.severity}|${i.code}|${i.parameterCode ?? ''}|${i.message}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

export function validateBloodLabSheet(sheet: ParsedSheet, ctx: ValidationContext): ValidationResult {
    const issues: ScanIssue[] = [];
    const emptyPatient: ValidationResult['patientCheck'] = { status: 'unverified', sheetName: sheet.patient.name, sheetDobYear: sheet.patient.dateOfBirthYear, sheetGender: sheet.patient.gender };
    const rejectAll = (code: RejectCode, message: string, patientCheck = emptyPatient): ValidationResult => ({
        accepted: false, rejectCode: code, rejectMessage: message, fields: [], issues: [...issues, issue('error', code, message)],
        patientCheck, sheetDate: sheet.sheetDate, recognizedCount: sheet.fields.length,
    });

    // (1) có đúng là phiếu xét nghiệm?
    if (sheet.keywordsFound.length < MIN_KEYWORDS || sheet.fields.length < MIN_RECOGNIZED_FIELDS) {
        return rejectAll('NOT_LAB_SHEET', `Ảnh không giống phiếu kết quả xét nghiệm máu (nhận diện ${sheet.fields.length} chỉ số, ${sheet.keywordsFound.length} từ khoá phiếu). Hãy chụp lại phiếu rõ nét, đủ bảng kết quả.`);
    }
    if (ctx.ocrAvgConfidence < MIN_AVG_CONFIDENCE_REJECT) {
        return rejectAll('LOW_OCR_QUALITY', `Chất lượng ảnh quá thấp (độ tin cậy OCR trung bình ${Math.round(ctx.ocrAvgConfidence)}%). Chụp lại: đủ sáng, thẳng góc, không rung.`);
    }
    if (ctx.ocrAvgConfidence < WARN_AVG_CONFIDENCE) {
        issues.push(issue('warning', 'LOW_OCR_QUALITY', `Chất lượng ảnh trung bình (${Math.round(ctx.ocrAvgConfidence)}%) — đối chiếu kỹ từng giá trị với ảnh.`));
    }

    // (2) bệnh nhân
    const pc = checkPatient(sheet, ctx, issues);
    const patientCheck = { status: pc.status, sheetName: pc.sheetName, sheetDobYear: pc.sheetDobYear, sheetGender: pc.sheetGender };
    if (pc.mismatch) {
        return rejectAll('PATIENT_MISMATCH', 'Thông tin bệnh nhân trên phiếu KHÔNG khớp hồ sơ của chỉ định này. Không điền kết quả để tránh nhầm bệnh nhân.', patientCheck);
    }

    // (3) thời điểm + ảnh trùng
    if (ctx.imageUsedByOtherTask) {
        return rejectAll('DUPLICATE_IMAGE', 'Ảnh phiếu này đã được dùng cho một nhiệm vụ xét nghiệm khác. Mỗi phiếu chỉ dùng cho 1 chỉ định.', patientCheck);
    }
    let staleSheetMessage: string | null = null;
    if (sheet.sheetDate) {
        const today = vnDateString(ctx.now);
        const ordered = vnDateString(ctx.orderedAt);
        if (sheet.sheetDate < ordered) {
            staleSheetMessage = `Ngày trên phiếu (${sheet.sheetDate}) trước thời điểm chỉ định (${ordered}) — hãy xác nhận kết quả còn phù hợp với lượt khám này.`;
            issues.push(issue('warning', 'STALE_SHEET', staleSheetMessage));
        }
        if (sheet.sheetDate > addDays(today, 1)) {
            return rejectAll('FUTURE_SHEET', `Ngày trên phiếu (${sheet.sheetDate}) ở tương lai — kiểm tra lại phiếu.`, patientCheck);
        }
    } else {
        issues.push(issue('warning', 'SHEET_DATE_MISSING', 'Không đọc được ngày lấy mẫu trên phiếu — không kiểm tra được phiếu cũ.'));
    }

    // (4) từng chỉ số
    for (const d of sheet.duplicates) {
        issues.push(issue('warning', 'DUPLICATE_PARAMETER', `Chỉ số ${d.parameterCode} xuất hiện nhiều dòng với giá trị khác nhau (${d.values.join(' / ')}) — lấy dòng đầu, hãy kiểm tra.`, d.parameterCode));
    }
    const fields = sheet.fields.map((f) => validateField(f, ctx));
    if (staleSheetMessage) {
        for (const field of fields) {
            if (field.status === 'ok') {
                field.status = 'needs_review';
                field.issues.push(issue('warning', 'STALE_SHEET', staleSheetMessage, field.parameterCode));
            }
        }
    }

    // (5) chéo chỉ số
    crossChecks(fields, issues);

    const usable = fields.filter((f) => f.status !== 'rejected');
    if (usable.length === 0) {
        return { ...rejectAll('NO_USABLE_FIELDS', 'Không chỉ số nào qua được bước kiểm tra của hệ thống — nhập tay hoặc chụp lại phiếu.', patientCheck), fields };
    }

    return {
        accepted: true,
        rejectCode: null,
        rejectMessage: null,
        fields,
        issues: dedupeIssues([...issues, ...fields.flatMap((f) => f.issues)]),
        patientCheck,
        sheetDate: sheet.sheetDate,
        recognizedCount: sheet.fields.length,
    };
}
