import { ChestXrayFeatures } from './chest-xray-image.analyzer';
import { parsePatientHeader } from './blood-lab-sheet.parser';
import { checkPatient, PatientRecord, vnDateString } from './blood-lab-sheet.validator';
import { OcrDocument, ScanIssue } from './lab-ocr.types';
import { normalizeText } from './text-normalize.util';

/**
 * Xác thực "ảnh này có phải phim X-quang NGỰC THẲNG (PA/AP) dùng cho khám tim mạch không" — THUẦN HÀM, không DB/IO.
 * Ba lớp bằng chứng:
 *   1. Thống kê/hình học ảnh (chest-xray-image.analyzer): ảnh xám, không phải trang giấy, đối xứng trái–phải, hai phế trường tối kẹp
 *      trung thất sáng, tỉ lệ khung hợp lý.
 *   2. OCR chữ in cháy trên phim (Tesseract): marker/từ khoá chiếu PA/AP, "CHEST/NGỰC"; từ khoá BỘ PHẬN KHÁC (knee, spine…) hoặc
 *      PHƯƠNG THỨC KHÁC (CT: WW/WL/kV/mAs/axial…) -> loại; nhiều dòng chữ -> là tài liệu/báo cáo -> loại.
 *   3. Định danh: họ tên/năm sinh cháy trên phim (nếu đọc được) phải khớp bệnh nhân; ngày chụp không trước ngày chỉ định; ảnh không
 *      được trùng với task khác.
 * GIỚI HẠN (nói rõ): đây là bộ lọc heuristic, KHÔNG phải mô hình phân loại ảnh y khoa. Nó chặn ảnh không phải phim ngực (tài liệu, ảnh màu,
 * phim nghiêng, phần cơ thể khác có chữ chú thích) nhưng CT lát cắt ngực không có chữ chú thích có thể lọt vì cấu trúc 2 phổi kẹp trung thất
 * giống phim thẳng. Khi có mô hình thật, bind vào cổng ChestXrayClassifier (chest-xray-classifier.port) — nó có quyền phủ quyết sau các lớp trên.
 */

export type XrayRejectCode =
    | 'NOT_GREYSCALE'
    | 'DOCUMENT_LIKE'
    | 'WRONG_BODY_PART'
    | 'WRONG_MODALITY'
    | 'LATERAL_VIEW'
    | 'NOT_CHEST_STRUCTURE'
    | 'PATIENT_MISMATCH'
    | 'STALE_STUDY'
    | 'FUTURE_STUDY'
    | 'DUPLICATE_IMAGE';

export interface XrayContext {
    patient: PatientRecord;
    orderedAt: Date;
    now: Date;
    imageUsedByOtherTask: boolean;
}

export interface XrayValidation {
    accepted: boolean;
    rejectCode: XrayRejectCode | null;
    rejectMessage: string | null;
    /** Điểm tin cậy HEURISTIC 0–100 (không phải xác suất). */
    score: number;
    view: 'PA' | 'AP' | 'unknown';
    evidence: { structure: boolean; ocrChestKeywords: string[]; ocrViewMarkers: string[]; textLines: number };
    patientCheck: { status: 'match' | 'mismatch' | 'unverified'; sheetName: string | null; sheetDobYear: number | null; sheetGender: string | null };
    studyDate: string | null;
    issues: ScanIssue[];
}

const WRONG_BODY_PART = [
    'knee', 'hand', 'wrist', 'foot', 'ankle', 'spine', 'lumbar', 'cervical', 'pelvis', 'abdomen', 'skull', 'head', 'shoulder', 'elbow', 'femur', 'hip', 'mammo',
    'cot song', 'that lung', 'bung', 'khop goi', 'ban tay', 'co tay', 'ban chan', 'xuong chau', 'khung chau', 'vai', 'so nao', 'xuong dui',
];
const WRONG_MODALITY = ['mri', 'ultrasound', 'echo', 'ecg', 'siêu âm', 'sieu am', 'axial', 'coronal', 'sagittal', 'slice', 'ww', 'wl', 'kv', 'mas', 'hu', 'ct scan', 'chup ct', 'cat lop'];
const CHEST_KEYWORDS = ['chest', 'thorax', 'lung', 'lungs', 'cxr', 'xquang', 'x-quang', 'x quang', 'nguc', 'phoi', 'tim phoi', 'heart', 'cardiac'];

const wordRe = (w: string) => new RegExp(`(?<![a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`);

/** Dòng "văn bản thật": >=3 từ có >=3 chữ cái và độ tin cậy trung bình đủ — loại nhiễu OCR trên ảnh X-quang. */
function realTextLines(doc: OcrDocument): number {
    let n = 0;
    for (const l of doc.lines) {
        const words = l.words.filter((w) => /[A-Za-zÀ-ỹ]{3,}/.test(w.text) && w.confidence >= 60);
        if (words.length >= 3) n++;
    }
    return n;
}

export function validateChestXray(f: ChestXrayFeatures, doc: OcrDocument, ctx: XrayContext): XrayValidation {
    const issues: ScanIssue[] = [];
    // Chỉ tin TỪ OCR có độ tin cậy cao: Tesseract hay "đọc" ra chữ vô nghĩa từ vân ảnh X-quang.
    const confidentText = doc.lines.flatMap((l) => l.words).filter((w) => w.confidence >= 75 && w.text.trim().length >= 2).map((w) => w.text).join(' ');
    const norm = normalizeText(confidentText);
    const rawUpper = confidentText;
    const textLines = realTextLines(doc);

    const ocrChestKeywords = CHEST_KEYWORDS.filter((k) => wordRe(k).test(norm));
    // marker chiếu phải là CHỮ HOA trong văn bản gốc (tránh bắt "pa"/"ap" trong từ khác)
    const hasPA = /(?<![A-Za-z])(PA|P-A|P\/A)(?![A-Za-z])/.test(rawUpper) || wordRe('postero-anterior').test(norm) || wordRe('thang').test(norm);
    const hasAP = /(?<![A-Za-z])(AP|A-P|A\/P)(?![A-Za-z])/.test(rawUpper) || wordRe('antero-posterior').test(norm);
    const hasLat = wordRe('lateral').test(norm) || wordRe('nghieng').test(norm) || /(?<![A-Za-z])(LAT|LL|L-LAT|R-LAT)(?![A-Za-z])/.test(rawUpper);
    const ocrViewMarkers = [hasPA ? 'PA' : '', hasAP ? 'AP' : '', hasLat ? 'LAT' : ''].filter(Boolean);
    const view: XrayValidation['view'] = hasPA ? 'PA' : hasAP ? 'AP' : 'unknown';

    const header = parsePatientHeader(doc.lines.slice(0, 40));
    const patientIssues: ScanIssue[] = [];
    const pc = checkPatient({ patient: { name: header.name, dateOfBirthYear: header.dateOfBirthYear, dateOfBirthFull: header.dateOfBirthFull, gender: header.gender } }, ctx, patientIssues);
    const patientCheck = { status: pc.status, sheetName: pc.sheetName, sheetDobYear: pc.sheetDobYear, sheetGender: pc.sheetGender };
    // trên phim X-quang, "không đọc được tên" là chuyện thường — chỉ nhắc nhẹ
    const infoPatient = patientIssues.map((i) => (i.code === 'PATIENT_NOT_VERIFIED' ? { ...i, severity: 'info' as const, message: 'Không đọc được họ tên/năm sinh cháy trên phim — KTV tự đối chiếu bằng mắt với ảnh.' } : i));

    const base = { view, patientCheck, studyDate: header.sheetDate, evidence: { structure: false, ocrChestKeywords, ocrViewMarkers, textLines } };
    const reject = (code: XrayRejectCode, message: string, score = 0): XrayValidation => ({
        accepted: false, rejectCode: code, rejectMessage: message, score, issues: [...issues, ...infoPatient, { severity: 'error', code, message }], ...base,
    });

    // ── Lớp 1: ảnh ──
    if (f.chromaFraction > 0.5) return reject('NOT_GREYSCALE', 'Ảnh là ảnh màu — phim X-quang phải là ảnh xám. Tải ảnh xuất từ máy/PACS, không chụp màn hình hay ảnh màu.');
    if (f.whiteFraction > 0.4 || textLines >= 12) return reject('DOCUMENT_LIKE', 'Ảnh giống trang giấy/tài liệu/báo cáo (nhiều chữ, nền trắng), không phải phim X-quang.');

    // ── Lớp 2: OCR chữ cháy trên phim ──
    const wrongPart = WRONG_BODY_PART.find((k) => wordRe(k).test(norm));
    if (wrongPart && ocrChestKeywords.length === 0) return reject('WRONG_BODY_PART', `Chữ trên phim cho thấy bộ phận khác ("${wrongPart}"), không phải X-quang ngực.`);
    const wrongModality = WRONG_MODALITY.filter((k) => wordRe(k).test(norm) || (k.length <= 3 && new RegExp(`(?<![A-Za-z])${k.toUpperCase()}(?![A-Za-z])`).test(rawUpper)));
    if (wrongModality.length >= 2 || (wrongModality.length === 1 && /axial|coronal|sagittal|ww|wl|kv|mas|slice|mri|echo|ecg/.test(wrongModality[0]))) {
        return reject('WRONG_MODALITY', `Chữ trên ảnh gợi ý không phải X-quang ngực thẳng (${wrongModality.join(', ')}) — ví dụ CT/MRI/siêu âm.`);
    }
    if (hasLat && !hasPA && !hasAP) return reject('LATERAL_VIEW', 'Phim ghi tư thế nghiêng (LAT). Dịch vụ này là X-quang ngực THẲNG (PA/AP).');

    // ── Cấu trúc ──
    const structure =
        f.symmetry >= 0.3 && f.lungContrastMin >= 0.3 && f.lungBalance <= 1.3 && f.aspect >= 0.6 && f.aspect <= 1.6 && f.std >= 12 && f.mean >= 40 && f.mean <= 215;
    const strongText = ocrChestKeywords.length > 0 && (hasPA || hasAP);
    if (!structure && !(strongText && f.symmetry >= 0.2 && f.lungContrastMin >= 0.1)) {
        return reject('NOT_CHEST_STRUCTURE', 'Không nhận ra cấu trúc phim ngực thẳng (đối xứng 2 phế trường kẹp trung thất). Ảnh có thể là phim nghiêng, bộ phận khác, bị cắt/xoay lệch, hoặc không phải X-quang.');
    }

    // ── Điểm heuristic ──
    let score = 0;
    score += Math.min(25, Math.max(0, f.symmetry) * 30);
    score += Math.min(25, Math.max(0, f.lungContrastMin) * 15);
    score += f.diaphragmStep > 0.5 ? 10 : 0;
    score += f.chromaFraction < 0.05 ? 10 : 0;
    score += ocrChestKeywords.length > 0 ? 10 : 0;
    score += hasPA || hasAP ? 15 : 0;
    score = Math.round(Math.min(100, score));

    if (f.darkCorners >= 2 && !strongText) {
        issues.push({ severity: 'warning', code: 'CT_SUSPECT', message: 'Nền đen ở nhiều góc ảnh giống lát cắt CT hơn phim thẳng — KTV xác nhận đúng là phim X-quang ngực.' });
    }
    if (f.diaphragmStep < 0.5 && !strongText) {
        issues.push({ severity: 'warning', code: 'NO_DIAPHRAGM_STEP', message: 'Không thấy vùng bụng/hoành sáng hơn phổi phía dưới — phim có thể bị cắt hoặc không phải ngực thẳng.' });
    }
    if (view === 'unknown') issues.push({ severity: 'info', code: 'VIEW_UNKNOWN', message: 'Không đọc được marker PA/AP trên phim.' });
    if (wrongPart) issues.push({ severity: 'warning', code: 'OTHER_BODY_PART_WORD', message: `Có chữ "${wrongPart}" trên phim cạnh từ khoá ngực — kiểm tra lại.` });

    // ── Lớp 3: định danh / thời điểm / trùng ──
    if (pc.mismatch) {
        return { ...reject('PATIENT_MISMATCH', 'Thông tin bệnh nhân cháy trên phim KHÔNG khớp hồ sơ của chỉ định này. Không lưu ảnh để tránh nhầm bệnh nhân.', score), evidence: { ...base.evidence, structure } };
    }
    if (ctx.imageUsedByOtherTask) return { ...reject('DUPLICATE_IMAGE', 'Ảnh này đã được dùng cho một chỉ định X-quang khác.', score), evidence: { ...base.evidence, structure } };
    if (header.sheetDate) {
        const today = vnDateString(ctx.now);
        const ordered = vnDateString(ctx.orderedAt);
        if (header.sheetDate < ordered) return { ...reject('STALE_STUDY', `Ngày chụp trên phim (${header.sheetDate}) trước thời điểm chỉ định (${ordered}) — có thể là phim cũ.`, score), evidence: { ...base.evidence, structure } };
        const t = new Date(`${today}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + 1);
        if (header.sheetDate > t.toISOString().slice(0, 10)) return { ...reject('FUTURE_STUDY', `Ngày chụp trên phim (${header.sheetDate}) ở tương lai.`, score), evidence: { ...base.evidence, structure } };
    } else {
        issues.push({ severity: 'info', code: 'STUDY_DATE_MISSING', message: 'Không đọc được ngày chụp cháy trên phim — không kiểm tra được phim cũ.' });
    }

    return {
        accepted: true, rejectCode: null, rejectMessage: null, score, view,
        evidence: { ...base.evidence, structure }, patientCheck, studyDate: header.sheetDate, issues: [...issues, ...infoPatient],
    };
}
