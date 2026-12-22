import { toParsedSheet } from './step4-clinical.check';
import { ExtractedRow, LocalLine } from './pipeline.types';

const row = (over: Partial<ExtractedRow>): ExtractedRow => ({
    parameterCode: 'GLU',
    rawName: 'Glucose',
    valueText: '5.2',
    unit: 'mmol/L',
    referenceText: '3.9 - 6.4',
    flag: 'NONE',
    confidence: 95,
    bbox: { x0: 600, y0: 400, x1: 700, y1: 420 },
    ...over,
});

describe('toParsedSheet — confidence from the extracted result cell', () => {
    const noGender = { name: null, dateOfBirthYear: null, dateOfBirthFull: null, gender: null };

    it('retains a confidently parsed row even when the name is split across OCR boxes', () => {
        const fragments: LocalLine[] = [
            { text: 'Bạch cầu', confidence: 95, bbox: [100, 400, 280, 420] },
            { text: 'WBC', confidence: 95, bbox: [285, 400, 340, 420] },
            { text: '5.2', confidence: 95, bbox: [600, 400, 700, 420] },
        ];
        const { parsed, unconfirmed } = toParsedSheet([row({ rawName: 'Bạch cầu WBC' })], noGender, [], fragments);

        expect(parsed.fields).toHaveLength(1);
        expect(parsed.fields[0]).toMatchObject({ parameterCode: 'GLU', value: 5.2, confidence: 95, bbox: { x0: 600, y0: 400 } });
        expect(unconfirmed).toEqual([]);
    });

    it('omits an extracted value when the result cell confidence is below the review threshold', () => {
        const { parsed, unconfirmed } = toParsedSheet([row({ confidence: 55 })], noGender, [], []);

        expect(parsed.fields).toHaveLength(0);
        expect(unconfirmed).toEqual(['GLU']);
    });
});

describe('toParsedSheet — khoảng tham chiếu theo giới tính', () => {
    const rows: ExtractedRow[] = [row({ parameterCode: 'HGB', rawName: 'Hemoglobin', valueText: '12.5', unit: 'g/dL', referenceText: 'Nam: 13.0 - 17.0 Nữ: 12.0 - 15.0' })];
    const noGender = { name: null, dateOfBirthYear: null, dateOfBirthFull: null, gender: null };

    it('giới tính trên header đọc không được -> dùng giới tính HỒ SƠ để chọn khoảng của nữ (không lấy nhầm khoảng của nam)', () => {
        const { parsed } = toParsedSheet(rows, noGender, [], [], 'female');
        expect(parsed.fields[0].reference).toMatchObject({ min: 12.0, max: 15.0 });
    });
    it('hồ sơ là nam -> khoảng của nam', () => {
        const { parsed } = toParsedSheet(rows, noGender, [], [], 'male');
        expect(parsed.fields[0].reference).toMatchObject({ min: 13.0, max: 17.0 });
    });
    it('hồ sơ không có giới tính -> dùng giới tính trên header', () => {
        const { parsed } = toParsedSheet(rows, { ...noGender, gender: 'female' }, [], [], null);
        expect(parsed.fields[0].reference).toMatchObject({ min: 12.0, max: 15.0 });
    });
});
