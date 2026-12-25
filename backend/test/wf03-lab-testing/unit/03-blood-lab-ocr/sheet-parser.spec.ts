/**
 * WF-03 · OCR phiếu xét nghiệm máu — bước đọc: từ dòng chữ OCR -> header bệnh nhân + tên chỉ số / giá trị / đơn vị.
 */
import { matchAlias, parsePatientHeader, parseReferenceRange } from '../../../../src/modules/lab-test/lab-ocr/blood-lab-sheet.parser';
import { levenshtein, normalizeText, normalizeUnit, parseDecimal, roundTo } from '../../../../src/modules/lab-test/lab-ocr/text-normalize.util';
import { ocrDoc, sheet } from './sheet.fixtures';

const byCode = (p: ReturnType<typeof sheet>) => Object.fromEntries(p.fields.map((f) => [f.parameterCode, f]));

describe('WF-03 / Blood OCR — tiện ích chuẩn hoá', () => {
    it.each([
        ['7,85', 7.85], ['7.85', 7.85], ['1.234,5', 1234.5], ['1,234.5', 1234.5], ['1.2.3', null], ['1,2,3', null], ['abc', null],
    ])('parseDecimal(%s) = %s', (raw, expected) => expect(parseDecimal(raw)).toBe(expected));

    it.each([['×10^9/L', '10^9/l'], ['x10*9/l', '10^9/l'], ['10E9/L', '10^9/l'], ['µmol/L', 'umol/l'], ['(mmol/L)', 'mmol/l']])(
        'normalizeUnit(%s) = %s',
        (raw, expected) => expect(normalizeUnit(raw)).toBe(expected),
    );

    it('normalizeText bỏ dấu tiếng Việt, giữ dấu thập phân', () => {
        expect(normalizeText('Đường  huyết, 3,9')).toBe('duong huyet 3,9');
    });

    it('levenshtein / roundTo', () => {
        expect(levenshtein('nguyen', 'nguyin')).toBe(1);
        expect(roundTo(1.005, 2)).toBe(1.01);
    });
});

describe('WF-03 / Blood OCR — header bệnh nhân', () => {
    const header = (...lines: string[]) => parsePatientHeader(ocrDoc(lines).lines);

    it('đọc họ tên, năm sinh, giới tính, ngày lấy mẫu', () => {
        expect(header('Họ và tên: Trần Thị Bích    Giới tính: Nữ', 'Ngày sinh: 5/3/1990', 'Ngày lấy mẫu: 1/12/2026')).toEqual({
            name: 'tran thi bich', gender: 'female', dateOfBirthYear: 1990, dateOfBirthFull: '05/03/1990', sheetDate: '2026-12-01',
        });
    });

    it('không đọc được thì để null (không đoán)', () => {
        expect(header('PHÒNG XÉT NGHIỆM')).toEqual({ name: null, gender: null, dateOfBirthYear: null, dateOfBirthFull: null, sheetDate: null });
    });

    it('ngày lấy mẫu vô lý (tháng 13) bị bỏ', () => {
        expect(header('Ngày lấy mẫu: 12/13/2026').sheetDate).toBeNull();
    });
});

describe('WF-03 / Blood OCR — khoảng tham chiếu in trên phiếu', () => {
    it.each([
        ['3.4 - 9.6', null, 3.4, 9.6],
        ['3,9–6,4', null, 3.9, 6.4],
        ['< 14', null, null, 14],
        ['≥ 60', null, 60, null],
        ['Nam: 13.2-16.6; Nữ: 11.6-15.0', 'female', 11.6, 15],
        ['Nam: 13.2-16.6; Nữ: 11.6-15.0', 'male', 13.2, 16.6],
    ])('"%s" (%s) -> [%s, %s]', (text, gender, min, max) => {
        expect(parseReferenceRange(text, gender as any)).toMatchObject({ min, max });
    });

    it('chuỗi không phải khoảng -> null', () => {
        expect(parseReferenceRange('âm tính')).toBeNull();
        expect(parseReferenceRange('')).toBeNull();
    });
});

describe('WF-03 / Blood OCR — parseBloodLabSheet', () => {
    it('quét ra parameter + value + đơn vị + cờ H/L + khoảng tham chiếu', () => {
        const f = byCode(sheet());
        expect(Object.keys(f)).toEqual(['WBC', 'HGB', 'PLT', 'GLU']);
        expect(f.WBC).toMatchObject({ value: 7.85, rawUnit: '10^9/L', sheetFlag: null, reference: { min: 4, max: 10 } });
        expect(f.HGB).toMatchObject({ value: 112, rawUnit: 'g/L', sheetFlag: 'L' });
        expect(f.GLU).toMatchObject({ value: 7.2, rawUnit: 'mmol/L', sheetFlag: 'H' });
    });

    it('chỉ đọc trong vùng bảng: dòng chữ ký/ghi chú không sinh chỉ số', () => {
        const p = sheet();
        expect(p.fields).toHaveLength(4);
        expect(p.regions.table!.y0).toBeGreaterThan(p.regions.header!.y0);
    });

    it('chỉ số lặp với giá trị khác nhau -> giữ dòng đầu + ghi duplicates', () => {
        const p = sheet(['PLT   250   10^9/L', 'PLT   90   10^9/L']);
        expect(byCode(p).PLT.value).toBe(250);
        expect(p.duplicates).toEqual([{ parameterCode: 'PLT', values: [250, 90] }]);
    });

    it.each([
        ['cột kết quả rơi mất, chỉ còn khoảng tham chiếu', 'HGB   130 - 170   g/L'],
        ['kết quả định tính', 'Glucose   Âm tính'],
    ])('không lấy nhầm: %s', (_label, row) => {
        const p = sheet([row]);
        expect(p.fields).toHaveLength(0);
        expect(p.unmatchedLines).toHaveLength(1);
    });

    it('giá trị bị chặn "< 14" giữ cờ censor', () => {
        const [f] = sheet(['hs-Troponin T   < 14   ng/L']).fields;
        expect(f).toMatchObject({ value: 14, censor: '<' });
    });

    it('matchAlias ưu tiên tên dài nhất và không khớp giữa chừng một từ', () => {
        expect(matchAlias('nt-probnp 850 pg/ml')?.entry.spec?.code).toBe('NTPROBNP');
        expect(matchAlias('xyzwbcxyz 5')).toBeNull();
    });
});
