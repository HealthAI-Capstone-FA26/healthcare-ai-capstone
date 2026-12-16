import { ChestXrayFeatures } from './chest-xray-image.analyzer';
import { daysSinceStudy, validateChestXray, XrayContext } from './chest-xray.validator';
import { OcrDocument } from './lab-ocr.types';

const feats = (over: Partial<ChestXrayFeatures> = {}): ChestXrayFeatures => ({
    width: 2000, height: 2400, aspect: 0.83, chromaFraction: 0, whiteFraction: 0.05, darkFraction: 0.1, mean: 110, std: 55,
    symmetry: 0.7, lungContrast: 0.8, lungContrastMin: 0.6, lungBalance: 0.2, darkCorners: 0, lateralFill: 0.6, diaphragmStep: 0.9, ...over,
});

const box = { x0: 0, y0: 0, x1: 10, y1: 10 };
/** Mỗi chuỗi = 1 dòng OCR, độ tin cậy cao. */
const docOf = (...lines: string[]): OcrDocument => ({
    text: lines.join('\n'), avgConfidence: 90, width: 2000, height: 2400,
    lines: lines.map((t) => ({ text: t, confidence: 90, bbox: box, words: t.split(/\s+/).map((w) => ({ text: w, confidence: 90, bbox: box })) })),
});

const ctx = (over: Partial<XrayContext> = {}): XrayContext => ({
    patient: { fullName: 'Nguyen Van A', dateOfBirth: new Date('1980-05-10T00:00:00Z'), gender: 'male' },
    imageUsedByOtherTask: false, now: new Date('2026-12-16T00:00:00Z'), ...over,
});

const codes = (v: ReturnType<typeof validateChestXray>) => v.issues.map((i) => i.code);

describe('validateChestXray — chữ thông số phơi sáng (kV/mAs/WW/WL/HU)', () => {
    it('phim DR xuất từ PACS có "kV mAs" -> KHÔNG còn bị từ chối nhầm (trước đây bị WRONG_MODALITY)', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA', 'kV 120 mAs 4'), ctx());
        expect(v.accepted).toBe(true);
        expect(codes(v)).toContain('EXPOSURE_PARAM_TEXT');
    });
    it('chỉ có "kV" -> chấp nhận kèm cảnh báo', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA', 'kV 90'), ctx());
        expect(v.accepted).toBe(true);
        expect(codes(v)).toContain('EXPOSURE_PARAM_TEXT');
    });
    it('lớp phủ kiểu CT (WW/WL/kV/mAs/HU) -> từ chối', () => {
        const v = validateChestXray(feats(), docOf('WW 400 WL 40', 'kV 120 mAs 200 HU'), ctx());
        expect(v.accepted).toBe(false);
        expect(v.rejectCode).toBe('WRONG_MODALITY');
    });
    it('từ khoá CT/MRI mạnh -> từ chối ngay', () => {
        expect(validateChestXray(feats(), docOf('AXIAL SLICE 45'), ctx()).rejectCode).toBe('WRONG_MODALITY');
        expect(validateChestXray(feats(), docOf('MRI chest'), ctx()).rejectCode).toBe('WRONG_MODALITY');
    });
    it('từ khoá mạnh + thông số -> từ chối', () => {
        const v = validateChestXray(feats(), docOf('ECHO', 'kV 100'), ctx());
        expect(v.rejectCode).toBe('WRONG_MODALITY');
    });
});

describe('validateChestXray — ngày chụp (cảnh báo mềm, không từ chối)', () => {
    it('phim cũ > 30 ngày -> STUDY_DATE_OLD nhưng vẫn chấp nhận', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA', 'Ngay chup: 01/10/2026'), ctx());
        expect(v.accepted).toBe(true);
        expect(codes(v)).toContain('STUDY_DATE_OLD');
        expect(v.studyDate).toBe('2026-10-01');
    });
    it('ngày gần đây -> không cảnh báo', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA', 'Ngay chup: 10/12/2026'), ctx());
        expect(codes(v)).not.toContain('STUDY_DATE_OLD');
        expect(codes(v)).not.toContain('STUDY_DATE_FUTURE');
    });
    it('ngày ở tương lai -> STUDY_DATE_FUTURE', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA', 'Ngay chup: 01/02/2027'), ctx());
        expect(v.accepted).toBe(true);
        expect(codes(v)).toContain('STUDY_DATE_FUTURE');
    });
    it('ngưỡng tuỳ chỉnh', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA', 'Ngay chup: 10/12/2026'), ctx({ studyDateMaxAgeDays: 3 }));
        expect(codes(v)).toContain('STUDY_DATE_OLD');
    });
    it('daysSinceStudy', () => {
        expect(daysSinceStudy('2026-12-15', new Date('2026-12-16T00:00:00Z'))).toBe(1);
        expect(daysSinceStudy('bad', new Date())).toBeNull();
    });
});

describe('validateChestXray — hành vi cũ không đổi', () => {
    it('sai bệnh nhân vẫn bị từ chối', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA', 'Ho va ten: TRAN THI B', 'Nam sinh: 1990'), ctx());
        expect(v.accepted).toBe(false);
        expect(v.rejectCode).toBe('PATIENT_MISMATCH');
    });
    it('trùng ảnh vẫn bị từ chối', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA'), ctx({ imageUsedByOtherTask: true }));
        expect(v.rejectCode).toBe('DUPLICATE_IMAGE');
    });
    it('chữ bộ phận khác không có từ khoá ngực -> WRONG_BODY_PART', () => {
        expect(validateChestXray(feats(), docOf('KNEE AP view'), ctx()).rejectCode).toBe('WRONG_BODY_PART');
    });
    it('phim ngực bình thường được chấp nhận', () => {
        const v = validateChestXray(feats(), docOf('CHEST PA'), ctx());
        expect(v.accepted).toBe(true);
        expect(v.view).toBe('PA');
    });
});
