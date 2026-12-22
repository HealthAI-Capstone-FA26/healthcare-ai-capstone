/**
 * BƯỚC 4 — Hậu kiểm lâm sàng cục bộ.
 *  4.1 Mỗi giá trị được trích xuất phải THẤY được trên cùng hàng trong OCR cục bộ; không thấy -> needs_review.
 *      Sau đó quy đổi đơn vị, khoảng sinh lý, mất dấu thập phân, chéo mỡ máu (dùng lại validateBloodLabSheet).
 *  4.2 Gắn alert theo ngưỡng hệ thống: thực hiện ở LabOcrService qua RuleBasedLabDetector (ngưỡng của bạn, giữ nguyên).
 */
import { BLOOD_PARAM_BY_CODE, SHEET_KEYWORDS } from '../blood-parameter.catalog';
import { FIELD_CONF_REVIEW, ValidationContext, ValidationResult, validateBloodLabSheet } from '../blood-lab-sheet.validator';
import { parseReferenceRange } from '../blood-lab-sheet.parser';
import { BBox, ParsedSheet, ParsedSheetField, ParsedSheetPatient } from '../lab-ocr.types';
import { normalizeText, parseDecimal } from '../text-normalize.util';
import { ExtractedRow, LocalLine } from './pipeline.types';

/**
 * `referenceGender` = giới tính trong HỒ SƠ bệnh nhân, dùng để chọn khoảng tham chiếu khi phiếu in 2 khoảng "Nam .. / Nữ ..".
 * Ưu tiên hồ sơ (như bản OCR cũ); thiếu thì mới dùng giới tính đọc từ header. Nếu để null, parseReferenceRange sẽ lấy khoảng ĐẦU TIÊN
 * (thường là của nam) -> sai với bệnh nhân nữ.
 */
export function toParsedSheet(rows: ExtractedRow[], patient: ParsedSheetPatient, headerLines: LocalLine[], tableLines: LocalLine[], referenceGender?: 'male' | 'female' | null) {
    const all = [...headerLines, ...tableLines];
    const full = all.map((l) => normalizeText(l.text)).join(' \n ');
    const fields: ParsedSheetField[] = [];
    const unconfirmed: string[] = [];
    const duplicates: ParsedSheet['duplicates'] = [];

    for (const row of rows) {
        if (!BLOOD_PARAM_BY_CODE.has(row.parameterCode)) continue;
        const m = /^\s*([<>≤≥]?)\s*(\d[\d.,]*)\s*$/.exec(row.valueText);
        const value = m ? parseDecimal(m[2]) : null;
        if (value === null) continue;
        const first = fields.find((f) => f.parameterCode === row.parameterCode);
        if (first) {
            if (first.value !== value) duplicates.push({ parameterCode: row.parameterCode, values: [first.value, value] });
            continue;
        }
        if (row.confidence < FIELD_CONF_REVIEW) {
            unconfirmed.push(row.parameterCode);
            continue;
        }
        fields.push({
            parameterCode: row.parameterCode,
            rawName: row.rawName,
            rawValueText: row.valueText,
            value,
            censor: m![1] === '<' || m![1] === '≤' ? '<' : m![1] ? '>' : null,
            rawUnit: row.unit || null,
            sheetFlag: row.flag === 'NONE' ? null : row.flag,
            reference: parseReferenceRange(row.referenceText, referenceGender ?? patient.gender),
            confidence: row.confidence,
            bbox: row.bbox,
            lineText: `${row.rawName} ${row.valueText} ${row.unit} ${row.referenceText}`.trim(),
        });
    }

    const parsed: ParsedSheet = {
        keywordsFound: SHEET_KEYWORDS.filter((k) => full.includes(k)),
        patient, sheetDate: null, fields, duplicates,
        ignoredLines: [], unmatchedLines: [], regions: { header: null, table: null },
    };
    return { parsed, unconfirmed };
}

export function checkClinical(parsed: ParsedSheet, unconfirmed: string[], ctx: ValidationContext): ValidationResult {
    const result = validateBloodLabSheet(parsed, ctx);
    const omitted = [...new Set(unconfirmed)];
    if (omitted.length > 0) {
        result.issues.unshift({
            severity: 'warning',
            code: 'UNCONFIRMED_VALUES_OMITTED',
            message: `Không tự điền ${omitted.length} giá trị OCR (${omitted.join(', ')}) vì độ tin cậy của ô kết quả dưới ${FIELD_CONF_REVIEW}%.`,
        });
    }
    return result;
}

/** Đổi bbox từ ảnh đã xử lý về ảnh gốc. */
export function toOriginalBox(b: BBox, m: number[][]): BBox {
    const pts = [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]].map(([x, y]) => [
        m[0][0] * x + m[0][1] * y + m[0][2],
        m[1][0] * x + m[1][1] * y + m[1][2],
    ]);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    return { x0: Math.round(Math.min(...xs)), y0: Math.round(Math.min(...ys)), x1: Math.round(Math.max(...xs)), y1: Math.round(Math.max(...ys)) };
}
