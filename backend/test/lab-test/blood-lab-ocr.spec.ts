import { parseBloodLabSheet, parseReferenceRange } from '../../src/modules/lab-test/lab-ocr/blood-lab-sheet.parser';
import { validateBloodLabSheet, ValidationContext } from '../../src/modules/lab-test/lab-ocr/blood-lab-sheet.validator';
import { OcrDocument, OcrLine } from '../../src/modules/lab-test/lab-ocr/lab-ocr.types';

const line = (text: string, y: number, conf = 92): OcrLine => ({
    text, confidence: conf, bbox: { x0: 0, y0: y, x1: 1000, y1: y + 20 },
    words: text.split(' ').map((w, i) => ({ text: w, confidence: conf, bbox: { x0: i * 50, y0: y, x1: i * 50 + 40, y1: y + 20 } })),
});
const doc = (rows: string[], conf = 92): OcrDocument => ({
    text: rows.join('\n'), lines: rows.map((r, i) => line(r, i * 30, conf)), avgConfidence: conf, width: 1000, height: 2000,
});

const HEADER = [
    'PHIẾU KẾT QUẢ XÉT NGHIỆM',
    'Họ tên: NGUYỄN VĂN AN Năm sinh: 15/03/1968 Giới tính: Nam',
    'Ngày lấy mẫu: 12/12/2026 08:15',
    'Xét nghiệm Kết quả Đơn vị Khoảng tham chiếu',
];
const ctx = (over: Partial<ValidationContext> = {}): ValidationContext => ({
    patient: { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1968-03-15T00:00:00Z'), gender: 'male' },
    normalBands: new Map([['GLU', { min: 70, max: 99 }], ['HGB', { min: 13.2, max: 16.6 }]]),
    ocrAvgConfidence: 92,
    imageUsedByOtherTask: false,
    ...over,
});
const run = (rows: string[], c = ctx(), conf = 92, header = HEADER) =>
    validateBloodLabSheet(parseBloodLabSheet(doc([...header, ...rows], conf), { patientGender: 'male' }), c);

describe('parseReferenceRange', () => {
    it('đọc khoảng, giới hạn trên/dưới và chọn theo giới', () => {
        expect(parseReferenceRange('3.4 - 9.6')).toMatchObject({ min: 3.4, max: 9.6 });
        expect(parseReferenceRange('< 14')).toMatchObject({ min: null, max: 14 });
        expect(parseReferenceRange('≥ 60')).toMatchObject({ min: 60, max: null });
        expect(parseReferenceRange('Nam: 13.2-16.6 Nữ: 11.6-15.0', 'female')).toMatchObject({ min: 11.6, max: 15 });
    });
});

describe('blood lab OCR — parser + validator', () => {
    const rows = [
        'Số lượng bạch cầu (WBC) 7.85 10^9/L 3.4 - 9.6',
        'Bạch cầu trung tính 62.1 % 50 - 70',
        'Neut# 4.9 G/L 2 - 7',
        'Hemoglobin 11.2 L g/dL 13.2 - 16.6',
        'Tiểu cầu 245 10^9/L 135 - 317',
        'Glucose 5,2 mmol/L 3.9 - 5.6',
        'Creatinin 98 umol/L 62 - 106',
        'Cholesterol toàn phần 5.0 mmol/L < 5.2',
        'hs-Troponin T 18 ng/L < 14',
        'Troponin I 0.01 ng/mL < 0.04',
        'NT-proBNP 850 pg/mL < 125',
    ];

    it('điền đúng + quy đổi đơn vị + bỏ qua chỉ số lạ/số tuyệt đối', () => {
        const r = run(rows);
        expect(r.accepted).toBe(true);
        const v = (c: string) => r.fields.find((f) => f.parameterCode === c);
        expect(v('WBC')?.valueNumeric).toBe(7.85);
        expect(r.fields.find((f) => f.parameterCode === 'NEUT')).toBeUndefined(); // ngoài panel tim mạch
        expect(v('HGB')?.valueNumeric).toBe(11.2);
        expect(v('GLU')?.valueNumeric).toBe(94); // 5.2 mmol/L × 18.016
        expect(v('CREA')?.valueNumeric).toBe(1.11); // 98 µmol/L ÷ 88.4
        expect(v('TC')?.valueNumeric).toBe(193);
        expect(v('HSTNT')?.valueNumeric).toBe(18);
        expect(v('NTPROBNP')?.valueNumeric).toBe(850);
        expect(r.fields.filter((f) => f.parameterCode === 'HSTNT')).toHaveLength(1); // Troponin I không bị ghi vào hs-TnT
    });

    it('từ chối ảnh không phải phiếu xét nghiệm', () => {
        const r = validateBloodLabSheet(parseBloodLabSheet(doc(['Hôm nay trời đẹp quá', 'Đi chơi công viên']), {}), ctx());
        expect(r.accepted).toBe(false);
        expect(r.rejectCode).toBe('NOT_LAB_SHEET');
    });

    it('từ chối khi họ tên / năm sinh không khớp bệnh nhân', () => {
        const wrong = ctx({ patient: { fullName: 'Trần Thị Bình', dateOfBirth: new Date('1968-03-15T00:00:00Z'), gender: 'female' } });
        expect(run(rows, wrong).rejectCode).toBe('PATIENT_MISMATCH');
        const wrongDob = ctx({ patient: { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1975-01-01T00:00:00Z'), gender: 'male' } });
        expect(run(rows, wrongDob).rejectCode).toBe('PATIENT_MISMATCH');
    });

    it('không giới hạn ngày trên phiếu, nhưng vẫn từ chối ảnh trùng task khác', () => {
        const stale = run(rows);
        expect(stale.accepted).toBe(true);
        expect(stale.rejectCode).toBeNull();
        expect(stale.issues.some((i) => i.code.includes('SHEET'))).toBe(false);
        expect(stale.fields.every((f) => f.status !== 'needs_review' || !f.issues.some((i) => i.code.includes('SHEET')))).toBe(true);

        const futureHeader = [...HEADER.slice(0, 2), 'Ngày lấy mẫu: 01/01/2030 08:15', ...HEADER.slice(3)];
        const future = run(rows, ctx(), 92, futureHeader);
        expect(future.accepted).toBe(true);
        expect(future.rejectCode).toBeNull();

        expect(run(rows, ctx({ imageUsedByOtherTask: true })).rejectCode).toBe('DUPLICATE_IMAGE');
    });

    it('OCR mất dấu thập phân (7,2 -> 72 mmol/L) KHÔNG được điền, có gợi ý', () => {
        const r = run([...rows.slice(0, 5), 'Glucose 72 H mmol/L 3.9 - 5.6', 'Creatinin 98 umol/L 62 - 106']);
        const glu = r.fields.find((f) => f.parameterCode === 'GLU')!;
        expect(glu.status).toBe('rejected');
        expect(glu.valueNumeric).toBeNull();
        expect(glu.suggestedValue).toBeCloseTo(130, 0); // 7.2 mmol/L = 130 mg/dL
        expect(glu.issues.some((i) => i.code === 'POSSIBLE_DECIMAL_LOSS')).toBe(true);
    });

    it('từ chối giá trị ngoài khoảng sinh lý, đơn vị lạ, ký tự mờ', () => {
        const r = run([rows[0], rows[1], rows[4], 'Hemoglobin 112 g/dL 13.2 - 16.6', 'Creatinin 98 mg/mL 62 - 106', 'Glucose 5.2 mmol/L 3.9 - 5.6'], ctx(), 92);
        expect(r.fields.find((f) => f.parameterCode === 'HGB')?.status).toBe('rejected');
        expect(r.fields.find((f) => f.parameterCode === 'CREA')?.issues.some((i) => i.code === 'UNIT_NOT_SUPPORTED')).toBe(true);
    });

    it('quy đổi Hb g/L -> g/dL; mỡ máu mâu thuẫn (LDL > TC) bị đánh dấu xem lại', () => {
        const r2 = run([rows[0], 'Hemoglobin 132 g/L 130 - 166', 'Tiểu cầu 245 10^9/L 135 - 317', 'Cholesterol toàn phần 4.0 mmol/L < 5.2', 'LDL-C 4.5 mmol/L < 3.4']);
        expect(r2.fields.find((f) => f.parameterCode === 'HGB')?.valueNumeric).toBe(13.2);
        expect(r2.fields.find((f) => f.parameterCode === 'LDLC')?.status).toBe('needs_review');
        expect(r2.issues.some((i) => i.code === 'LDL_GT_TC')).toBe(true);
    });
});

/** Định dạng dòng lấy theo các phiếu VN thật (Chợ Rẫy/Bạch Mai/Medic…): tên kèm tiếng Việt trong ngoặc, "- NEU %", cờ "(L)", dấu phẩy thập phân,
 *  đơn vị đứng SAU khoảng tham chiếu, ion đồ "Na+/K+/Cl-", CK-MB tính bằng U/L, eGFR… */
describe('blood lab OCR — layout phiếu VN thực tế', () => {
    const real = [
        'WBC (Số lượng bạch cầu) 8,95 4.0 - 10.0 G/L',
        '- NEU % 62,4 45 - 75 %',
        '- NEU # 5,59 1.8 - 7.5 G/L',
        'RBC (Số lượng hồng cầu) 4,06 (L) 4.4 - 5.9 T/L',
        'HGB (Hemoglobin) 131(L) 136 - 175 g/L',
        'HCT (Hematocrit) 0,402 0.35 - 0.53 L/L',
        'MCHC (Nồng độ HGB trung bình) 326 320 - 360 g/L',
        'Glucose (mmol/L) (FPG) 7,2 (H) 3,9 - 6,4',
        'Ure 6,8 2,5 - 7,5 mmol/L',
        'Creatinin 108 (H) 62 - 106 mol/L',
        'Cholesterol, Total¹ 5,6 3,9 - 5,2 mmol/L',
        'HDL-cho 0,95 ≥ 0,9 mmol/L',
        'Ion Na 133 (L) 135 - 145 mmol/L',
        'Cl- 99 98 - 106 mmol/L',
        'Troponin-T hs (Roche) 32 < 14 ng/L',
        'CK-MB 41 ≤ 24 U/L',
        'eGFR (CKD-EPI) 68 ≥ 90 mL/min/1.73m²',
        'NT-proBNP 1450 pg/mL',
    ];
    const r = validateBloodLabSheet(parseBloodLabSheet(doc([...HEADER, ...real]), { patientGender: 'male' }), ctx());
    const v = (c: string) => r.fields.find((f) => f.parameterCode === c);

    it('đọc đúng khi đơn vị đứng sau khoảng tham chiếu, tên trong ngoặc, cờ (L)/(H)', () => {
        expect(r.accepted).toBe(true);
        expect(v('WBC')?.valueNumeric).toBe(8.95);
        expect(v('HGB')?.valueNumeric).toBe(13.1); // 131 g/L
        expect(v('GLU')?.valueNumeric).toBe(130); // unit nằm trong tên "(mmol/L)"
        expect(v('CREA')?.valueNumeric).toBe(1.22); // 'µmol/L' bị OCR đọc thành 'mol/L'
        expect(v('TC')?.valueNumeric).toBe(217);
        expect(v('HDLC')?.valueNumeric).toBe(37);
        expect(v('NA')?.valueNumeric).toBe(133);
        expect(v('HSTNT')?.valueNumeric).toBe(32);
        expect(v('NTPROBNP')?.valueNumeric).toBe(1450);
    });

    it('không bao giờ ghi CK-MB (U/L), eGFR, số tuyệt đối vào các chỉ số của hệ thống', () => {
        expect(r.fields.find((f) => f.parameterCode === 'CKMB')).toBeUndefined();
        expect(r.fields.find((f) => f.parameterCode === 'EGFR')).toBeUndefined();
        // chỉ số ngoài panel tim mạch (công thức BC, hồng cầu, Hct, MCHC, Ure, Cl) được nhận diện rồi bỏ qua
        for (const c of ['NEUT', 'RBC', 'HCT', 'MCHC', 'URE', 'CL']) expect(r.fields.find((f) => f.parameterCode === c)).toBeUndefined();
        expect(r.fields).toHaveLength(9); // WBC,HGB,GLU,CREA,TC,HDLC,NA,HSTNT,NTPROBNP
    });

    it('cột KẾT QUẢ bị rơi: KHÔNG lấy cận dưới khoảng tham chiếu làm kết quả', () => {
        const x = validateBloodLabSheet(parseBloodLabSheet(doc([...HEADER, 'Triglycerid mmol/L 0,46 - 1,88', 'Glucose 5,2 mmol/L 3,9 - 6,4', 'HGB 131 136 - 175 g/L', 'WBC 8,95 4 - 10 G/L']), {}), ctx());
        expect(x.fields.find((f) => f.parameterCode === 'TG')).toBeUndefined();
    });
});
