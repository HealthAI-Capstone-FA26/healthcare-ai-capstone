/**
 * WF-03 · OCR phiếu máu — bước kiểm tra phía backend trước khi điền vào form:
 * đúng là phiếu? đúng bệnh nhân? ảnh trùng? đơn vị / khoảng sinh lý / mất dấu thập phân?
 */
import { NormalBand, validateBloodLabSheet, ValidationContext } from '../../../../src/modules/lab-test/lab-ocr/blood-lab-sheet.validator';
import { BLOOD_PARAM_SPECS } from '../../../../src/modules/lab-test/lab-ocr/blood-parameter.catalog';
import { HEADER, ROWS, sheet } from './sheet.fixtures';

const context = (over: Partial<ValidationContext> = {}): ValidationContext => ({
    patient: { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1968-03-15T00:00:00Z'), gender: 'male' },
    normalBands: new Map<string, NormalBand>(),
    ocrAvgConfidence: 92,
    imageUsedByOtherTask: false,
    ...over,
});
const validate = (rows = ROWS, over: Partial<ValidationContext> = {}, header = HEADER) => validateBloodLabSheet(sheet(rows, header), context(over));
const field = (r: ReturnType<typeof validate>, code: string) => r.fields.find((f) => f.parameterCode === code)!;
const codes = (r: ReturnType<typeof validate>) => r.issues.map((i) => i.code);
/** 2 dòng tốt làm nền để phiếu đủ 3 chỉ số. */
const BASE = [ROWS[0], ROWS[2]];

describe('WF-03 / Blood OCR — validator: cấp độ phiếu', () => {
    it('phiếu hợp lệ -> accepted, khớp bệnh nhân, quy đổi g/L -> g/dL', () => {
        const r = validate();
        expect(r).toMatchObject({ accepted: true, rejectCode: null, recognizedCount: 4, sheetDate: '2026-12-12' });
        expect(r.patientCheck.status).toBe('match');
        expect(field(r, 'HGB')).toMatchObject({ valueNumeric: 11.2, unit: 'g/dL', status: 'ok' });
    });

    it('không đủ 3 chỉ số -> NOT_LAB_SHEET, không trả field nào', () => {
        const r = validate([ROWS[0]]);
        expect(r).toMatchObject({ accepted: false, rejectCode: 'NOT_LAB_SHEET', fields: [] });
    });

    it('độ tin cậy trung bình < 40 -> LOW_OCR_QUALITY; 40-59 -> chỉ cảnh báo', () => {
        expect(validate(ROWS, { ocrAvgConfidence: 39 }).rejectCode).toBe('LOW_OCR_QUALITY');
        const r = validate(ROWS, { ocrAvgConfidence: 50 });
        expect(r.accepted).toBe(true);
        expect(codes(r)).toContain('LOW_OCR_QUALITY');
    });

    it.each([
        ['khác năm sinh', { fullName: null, dateOfBirth: new Date('1990-01-01Z'), gender: null }],
    ])('phiếu của người khác (%s) -> PATIENT_MISMATCH', (_label, patient) => {
        const r = validate(ROWS, { patient });
        expect(r).toMatchObject({ accepted: false, rejectCode: 'PATIENT_MISMATCH', fields: [] });
        expect(r.patientCheck.status).toBe('mismatch');
    });

    it('phiếu không đọc được tên/năm sinh -> vẫn nhận nhưng cảnh báo PATIENT_NOT_VERIFIED', () => {
        const r = validate(ROWS, {}, [HEADER[0], HEADER[3]]);
        expect(r.patientCheck.status).toBe('unverified');
        expect(codes(r)).toContain('PATIENT_NOT_VERIFIED');
    });

    it.each(['Lê Thị Hoa', 'Nguyễn Văn Anh'])('lệch họ tên (%s) -> chỉ cảnh báo, không chặn', (fullName) => {
        const r = validate(ROWS, { patient: { fullName, dateOfBirth: null, gender: null } });
        expect(r).toMatchObject({ accepted: true, patientCheck: { status: 'unverified' } });
        expect(codes(r)).toContain('PATIENT_NAME_MISMATCH');
    });

    it('ảnh đã dùng cho task khác -> DUPLICATE_IMAGE', () => {
        expect(validate(ROWS, { imageUsedByOtherTask: true }).rejectCode).toBe('DUPLICATE_IMAGE');
    });
});

describe('WF-03 / Blood OCR — validator: từng chỉ số', () => {
    it('quy đổi đơn vị về chuẩn hệ thống', () => {
        const spec = BLOOD_PARAM_SPECS.find((s) => s.code === 'GLU')!;
        const f = field(validate(), 'GLU');
        expect(f.unit).toBe(spec.canonicalUnit);
        expect(f.source.conversionFactor).toBe(spec.units['mmol/l']);
        expect(f.valueNumeric).toBeCloseTo(7.2 * spec.units['mmol/l'], 0);
    });

    it('mất dấu thập phân (7,2 đọc thành 72) -> rejected kèm gợi ý, không tự điền', () => {
        const f = field(validate([...BASE, 'Glucose   72   mmol/L   3.9 - 6.4']), 'GLU');
        expect(f).toMatchObject({ status: 'rejected', valueNumeric: null });
        expect(f.suggestedValue).not.toBeNull();
        expect(f.issues.map((i) => i.code)).toContain('POSSIBLE_DECIMAL_LOSS');
    });

    it.each([
        ['đơn vị không hỗ trợ', 'HGB   112   IU/mL', 'UNIT_NOT_SUPPORTED'],
        ['ngoài khoảng sinh lý', 'PLT   999999   10^9/L', 'OUT_OF_PLAUSIBLE_RANGE'],
    ])('%s -> rejected (%s)', (_label, row, code) => {
        const rows = [ROWS[0], ROWS[3], row];
        const r = validate(rows);
        const rejected = r.fields.find((f) => f.status === 'rejected')!;
        expect(rejected.valueNumeric).toBeNull();
        expect(rejected.issues.map((i) => i.code)).toContain(code);
    });

    it('cờ H mâu thuẫn khoảng tham chiếu in trên phiếu -> needs_review', () => {
        const f = field(validate([...BASE, 'HGB   150 H   g/L   130 - 170']), 'HGB');
        expect(f.status).toBe('needs_review');
        expect(f.issues.map((i) => i.code)).toContain('FLAG_CONFLICT');
    });

    it('ký tự mờ: độ tin cậy < 35 -> rejected; 35-69 -> needs_review', () => {
        const at = (confidence: number) => {
            const parsed = sheet();
            parsed.fields[0].confidence = confidence;
            return validateBloodLabSheet(parsed, context()).fields[0];
        };
        expect(at(34).status).toBe('rejected');
        expect(at(60).status).toBe('needs_review');
    });

    it('LDL > Cholesterol toàn phần -> đánh dấu cả hai cần kiểm tra', () => {
        const r = validate([...BASE, 'Cholesterol, Total   180   mg/dL', 'LDL-C   220   mg/dL']);
        expect(codes(r)).toContain('LDL_GT_TC');
        expect(field(r, 'TC').status).toBe('needs_review');
        expect(field(r, 'LDLC').status).toBe('needs_review');
    });

    it('mọi chỉ số đều bị loại -> NO_USABLE_FIELDS nhưng vẫn trả field để KTV đối chiếu', () => {
        const r = validate(['WBC 7 IU/mL', 'PLT 250 IU/mL', 'HGB 112 IU/mL']);
        expect(r).toMatchObject({ accepted: false, rejectCode: 'NO_USABLE_FIELDS' });
        expect(r.fields).toHaveLength(3);
    });
});
