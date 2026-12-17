/**
 * BƯỚC 4 — Hậu kiểm lâm sàng cục bộ.
 *  4.1 Mỗi giá trị được trích xuất phải THẤY được trên cùng hàng trong OCR cục bộ; không thấy -> needs_review.
 *      Sau đó quy đổi đơn vị, khoảng sinh lý, mất dấu thập phân, chéo mỡ máu (dùng lại validateBloodLabSheet).
 *  4.2 Gắn alert theo ngưỡng hệ thống: thực hiện ở LabOcrService qua RuleBasedLabDetector (ngưỡng của bạn, giữ nguyên).
 */
import { BLOOD_PARAM_BY_CODE, SHEET_KEYWORDS } from '../blood-parameter.catalog';
import { ValidationContext, ValidationResult, validateBloodLabSheet } from '../blood-lab-sheet.validator';
import { parseReferenceRange } from '../blood-lab-sheet.parser';
import { BBox, ParsedSheet, ParsedSheetField, ParsedSheetPatient } from '../lab-ocr.types';
import { normalizeText, parseDecimal } from '../text-normalize.util';
import { ExtractedRow, LocalLine } from './pipeline.types';

const UNCONFIRMED = 50; // dưới ngưỡng review (70), trên ngưỡng loại (35)

/** Tìm giá trị của dòng `rawName` trong OCR cục bộ. Trả null nếu không xác nhận được. */
export function confirmLocally(row: ExtractedRow, value: number, lines: LocalLine[]): LocalLine | null {
    const name = normalizeText(row.rawName);
    if (!name) return null;
    for (const anchor of lines.filter((l) => normalizeText(l.text).includes(name))) {
        const [, y0, , y1] = anchor.bbox;
        for (const l of lines) {
            const cy = (l.bbox[1] + l.bbox[3]) / 2;
            if (cy < y0 || cy > y1) continue;
            // cùng khung với tên thì bỏ phần tên trước khi dò số
            const text = l === anchor ? normalizeText(l.text).replace(name, ' ') : l.text;
            // chỉ lấy số ĐẦU TIÊN của khung và bỏ các ô KHÔNG phải ô kết quả (nếu không, số trùng hợp ở ô khác sẽ "xác nhận nhầm"):
            //  - khoảng tham chiếu "3.9 - 6.4"; - giới hạn tham chiếu "< 5.2" / "≤ 200" (trừ khi chính giá trị API cũng là dạng bị chặn);
            //  - đơn vị luỹ thừa "10^9/L", "10*3/uL", "10³/µL".
            if (/\d\s*[-–]\s*\d/.test(text)) continue;
            if (!/^\s*[<>≤≥]/.test(row.valueText) && /^\s*[<>≤≥]/.test(text)) continue;
            if (/^\s*\d+\s*(?:[\^*x×]|[⁰¹²³⁴-⁹])\s*\d*\s*\//i.test(text) || /^\s*10\s*[\^*]\s*\d/.test(text) || /^\s*10[⁰¹²³⁴-⁹]/.test(text)) continue;
            const token = /\d[\d.,]*/.exec(text)?.[0].replace(/[.,]$/, '');
            if (token && parseDecimal(token) === value) return l;
        }
    }
    return null;
}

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
        const local = confirmLocally(row, value, tableLines);
        if (!local) unconfirmed.push(row.parameterCode);
        const [x0, y0, x1, y1] = local?.bbox ?? [0, 0, 0, 0];
        fields.push({
            parameterCode: row.parameterCode,
            rawName: row.rawName,
            rawValueText: row.valueText,
            value,
            censor: m![1] === '<' || m![1] === '≤' ? '<' : m![1] ? '>' : null,
            rawUnit: row.unit || null,
            sheetFlag: row.flag === 'NONE' ? null : row.flag,
            reference: parseReferenceRange(row.referenceText, referenceGender ?? patient.gender),
            confidence: local ? local.confidence : UNCONFIRMED,
            bbox: { x0, y0, x1, y1 },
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
    for (const f of result.fields.filter((x) => unconfirmed.includes(x.parameterCode))) {
        const issue = {
            severity: 'warning' as const, code: 'VALUE_NOT_CONFIRMED_LOCALLY', parameterCode: f.parameterCode,
            message: 'OCR cục bộ không thấy giá trị này trên cùng hàng — đối chiếu kỹ với ảnh.',
        };
        f.issues.push(issue);
        result.issues.push(issue);
        if (f.status === 'ok') f.status = 'needs_review';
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
