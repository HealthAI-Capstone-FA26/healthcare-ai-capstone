/**
 * BƯỚC 1 (tiếp) — Đọc và đối chiếu HEADER (họ tên, năm sinh, giới) cục bộ trước khi phân tích kết quả.
 * Thích ứng bố cục: giá trị nằm cùng khung với nhãn, bên phải nhãn, hoặc ngay dưới nhãn.
 */
import { ParsedSheetPatient } from '../lab-ocr.types';
import { normalizeText } from '../text-normalize.util';
import { LocalLine } from './pipeline.types';

const LABELS = {
    name: /(?:ho (?:va )?ten(?: benh nhan| bnh nhan| nguoi benh| bn)?|ten benh nhan|ten bn|patient(?:'s)? name|full name)/,
    dob: /(?:ngay(?: thang)? (?:nam )?sinh|nam sinh|date of birth|dob)/,
    age: /(?:tuoi|age)/,
    gender: /(?:gioi tinh|gioi|gender|sex)/,
};
const ANY_LABEL = new RegExp(`(?<![a-z])(?:${Object.values(LABELS).map((r) => r.source).join('|')}|dia chi|ma bn|ma benh nhan|pid|sdt|khoa)(?![a-z])`);

function valueOf(lines: LocalLine[], label: RegExp): string | null {
    for (const line of lines) {
        const text = normalizeText(line.text);
        const m = new RegExp(`(?<![a-z])${label.source}(?![a-z])`).exec(text);
        if (!m) continue;
        // 1) cùng khung với nhãn; cắt trước nhãn kế tiếp
        const inline = text.slice(m.index + m[0].length).replace(/^[\s:.\-]+/, '').split(ANY_LABEL)[0].trim();
        if (inline) return inline;
        const [x0, y0, x1, y1] = line.bbox;
        const h = y1 - y0;
        // 2) khung gần nhất bên phải cùng hàng, 3) khung ngay dưới
        const right = lines
            .filter((l) => l.bbox[0] >= x1 - h && Math.abs((l.bbox[1] + l.bbox[3]) / 2 - (y0 + y1) / 2) < h * 0.7 && l !== line)
            .sort((a, b) => a.bbox[0] - b.bbox[0])[0];
        const below = lines.find((l) => l !== line && l.bbox[1] >= y1 - 4 && l.bbox[1] < y1 + h * 1.5 && Math.abs(l.bbox[0] - x0) < h * 3);
        const next = right ?? below;
        if (next) {
            const v = normalizeText(next.text).replace(/^[\s:.\-]+/, '');
            if (v && !ANY_LABEL.test(v)) return v;
        }
    }
    return null;
}

/** Tuổi ghi theo tháng/ngày/tuần (trẻ sơ sinh) -> coi là 0 tuổi. */
const SUB_YEAR_UNIT = /^\s*\d{1,3}\s*(?:thang|month|mo(?![a-z])|ngay|day|tuan|week)/;

/**
 * Suy năm sinh từ TUỔI in trên phiếu. Tuổi chỉ chính xác ±1 năm (tuỳ đã qua sinh nhật chưa) nên KHÔNG được so bằng nhau
 * với năm sinh hồ sơ — trước đây làm phiếu đúng bệnh nhân bị từ chối nhầm (PATIENT_DOB_MISMATCH) quanh ngày sinh nhật.
 *  - Có năm sinh hồ sơ (`expectedBirthYear`): nếu tuổi khớp ±1 năm -> trả đúng năm hồ sơ (không mismatch); lệch hơn -> trả năm
 *    suy ra để checkPatient vẫn báo mismatch thật (nhầm người).
 *  - Không có năm sinh hồ sơ: trả null (không có gì để đối chiếu, tránh suy diễn).
 */
function birthYearFromAge(ageYears: number, now: Date, expectedBirthYear?: number | null): number | null {
    if (!expectedBirthYear) return null;
    const afterBirthday = now.getFullYear() - ageYears;
    return expectedBirthYear === afterBirthday || expectedBirthYear === afterBirthday - 1 ? expectedBirthYear : afterBirthday;
}

export function readHeader(lines: LocalLine[], now = new Date(), expectedBirthYear?: number | null): ParsedSheetPatient {
    const rawName = valueOf(lines, LABELS.name)?.replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim() ?? '';
    const dob = valueOf(lines, LABELS.dob) ?? '';
    const full = /(\d{1,2})\s*[/.\-]\s*(\d{1,2})\s*[/.\-]\s*(\d{4})/.exec(dob);
    let year = full ? Number(full[3]) : Number(/(?<!\d)(19|20)\d{2}(?!\d)/.exec(dob)?.[0] ?? 0) || null;
    if (!year) {
        const ageText = valueOf(lines, LABELS.age) ?? '';
        const age = SUB_YEAR_UNIT.test(ageText) ? 0 : Number(/^\d{1,3}/.exec(ageText)?.[0] ?? NaN);
        if (Number.isFinite(age)) year = birthYearFromAge(age, now, expectedBirthYear);
    }
    const g = valueOf(lines, LABELS.gender) ?? '';
    return {
        name: rawName.split(' ').length >= 2 ? rawName : null,
        dateOfBirthYear: year,
        dateOfBirthFull: full ? `${full[1].padStart(2, '0')}/${full[2].padStart(2, '0')}/${full[3]}` : null,
        gender: /^(nam|male|m)(?![a-z])/.test(g) ? 'male' : /^(nu|female|f)(?![a-z])/.test(g) ? 'female' : null,
    };
}
