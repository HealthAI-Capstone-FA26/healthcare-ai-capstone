import { confirmLocally, toParsedSheet } from './step4-clinical.check';
import { ExtractedRow, LocalLine } from './pipeline.types';

const ln = (text: string, x0: number, y0: number, x1: number, y1: number): LocalLine => ({ text, confidence: 95, bbox: [x0, y0, x1, y1] });
const row = (over: Partial<ExtractedRow>): ExtractedRow => ({ parameterCode: 'GLU', rawName: 'Glucose', valueText: '5.2', unit: 'mmol/L', referenceText: '3.9 - 6.4', flag: 'NONE', ...over });

/** 1 hàng bảng: tên | kết quả | đơn vị | tham chiếu */
const tableRow = (y: number, name: string, value: string, unit: string, ref: string): LocalLine[] => [
    ln(name, 100, y, 400, y + 40), ln(value, 600, y + 2, 700, y + 42), ln(unit, 900, y, 1100, y + 40), ln(ref, 1200, y, 1500, y + 40),
];

describe('confirmLocally — đối chiếu giá trị API với OCR cục bộ', () => {
    it('xác nhận khi số thấy trên cùng hàng', () => {
        expect(confirmLocally(row({}), 5.2, tableRow(400, 'Glucose', '5.2', 'mmol/L', '3.9 - 6.4'))).not.toBeNull();
    });
    it('dấu phẩy thập phân', () => {
        expect(confirmLocally(row({ valueText: '5,2' }), 5.2, tableRow(400, 'Glucose', '5,2', 'mmol/L', '3.9 - 6.4'))).not.toBeNull();
    });
    it('tên và số cùng 1 khung', () => {
        expect(confirmLocally(row({}), 5.2, [ln('Glucose 5.2 mmol/L', 100, 400, 1100, 440)])).not.toBeNull();
    });
    it('giá trị trích xuất KHÔNG có trên phiếu -> không xác nhận', () => {
        expect(confirmLocally(row({ valueText: '6.1' }), 6.1, tableRow(400, 'Glucose', '5.2', 'mmol/L', '3.9 - 6.4'))).toBeNull();
    });
    it('giá trị bị chặn "< 0.01" vẫn xác nhận được', () => {
        const r = row({ parameterCode: 'HSTNT', rawName: 'hs-Troponin T', valueText: '< 0.01', unit: 'ng/mL', referenceText: '< 0.014' });
        expect(confirmLocally(r, 0.01, tableRow(400, 'hs-Troponin T', '< 0.01', 'ng/mL', '< 0.014'))).not.toBeNull();
    });
    it('KHÔNG xác nhận nhầm bằng ô giới hạn tham chiếu "< 5.2" khi ô kết quả thật là 4.1', () => {
        const lines = tableRow(400, 'Glucose', '4.1', 'mmol/L', '< 5.2');
        expect(confirmLocally(row({ valueText: '5.2' }), 5.2, lines)).toBeNull();
    });
    it('KHÔNG xác nhận nhầm bằng ô đơn vị luỹ thừa "10^9/L" (WBC thật = 7.2, API đọc nhầm 10)', () => {
        const r = row({ parameterCode: 'WBC', rawName: 'WBC', valueText: '10', unit: '10^9/L', referenceText: '4.0 - 10.0' });
        expect(confirmLocally(r, 10, tableRow(400, 'WBC', '7.2', '10^9/L', '4.0 - 10.0'))).toBeNull();
    });
    it('không nhầm sang hàng khác', () => {
        const lines = [...tableRow(400, 'Glucose', '4.4', 'mmol/L', '3.9 - 6.4'), ...tableRow(460, 'Creatinine', '5.2', 'umol/L', '60 - 110')];
        expect(confirmLocally(row({}), 5.2, lines)).toBeNull();
    });
});


describe('toParsedSheet — khoảng tham chiếu theo giới tính', () => {
    const rows: ExtractedRow[] = [row({ parameterCode: 'HGB', rawName: 'Hemoglobin', valueText: '12.5', unit: 'g/dL', referenceText: 'Nam: 13.0 - 17.0 Nữ: 12.0 - 15.0' })];
    const table = tableRow(400, 'Hemoglobin', '12.5', 'g/dL', 'Nam: 13.0 - 17.0 Nữ: 12.0 - 15.0');
    const noGender = { name: null, dateOfBirthYear: null, dateOfBirthFull: null, gender: null };

    it('giới tính trên header đọc không được -> dùng giới tính HỒ SƠ để chọn khoảng của nữ (không lấy nhầm khoảng của nam)', () => {
        const { parsed } = toParsedSheet(rows, noGender, [], table, 'female');
        expect(parsed.fields[0].reference).toMatchObject({ min: 12.0, max: 15.0 });
    });
    it('hồ sơ là nam -> khoảng của nam', () => {
        const { parsed } = toParsedSheet(rows, noGender, [], table, 'male');
        expect(parsed.fields[0].reference).toMatchObject({ min: 13.0, max: 17.0 });
    });
    it('hồ sơ không có giới tính -> dùng giới tính trên header', () => {
        const { parsed } = toParsedSheet(rows, { ...noGender, gender: 'female' }, [], table, null);
        expect(parsed.fields[0].reference).toMatchObject({ min: 12.0, max: 15.0 });
    });
});
