/**
 * WF-03 · Bộ sinh ảnh phiếu xét nghiệm: ngưỡng khớp seed và phiếu đi qua được bộ đọc/kiểm tra của backend.
 */
import { validateBloodLabSheet } from '../../../../src/modules/lab-test/lab-ocr/blood-lab-sheet.validator';
import { PANEL_CODES } from '../../../../src/modules/lab-test/lab-ocr/blood-parameter.catalog';
import { readHeader } from '../../../../src/modules/lab-test/lab-ocr/pipeline/step1-header.validator';
import { extractLocalRows } from '../../../../src/modules/lab-test/lab-ocr/pipeline/step3-local.extractor';
import { toParsedSheet } from '../../../../src/modules/lab-test/lab-ocr/pipeline/step4-clinical.check';
import { buildLabSheet, generateLabSheetImage, LabSheet, LabSheetOptions, Scenario } from '../../support/lab-sheet-generator';
import { headerCells, row } from '../../support/ocr-sidecar';

jest.setTimeout(60_000);

const MALE: LabSheetOptions = { fullName: 'Nguyễn Văn An', gender: 'male', birthYear: 1968, sampleDate: '2026-12-20' };
const FEMALE: LabSheetOptions = { fullName: 'Trần Thị Bích', gender: 'female', birthYear: 1975, sampleDate: '2026-12-20' };
const refs = (sheet: LabSheet) => Object.fromEntries(sheet.rows.map((r) => [r.code, r.referenceText]));

/** Đưa nội dung phiếu (dạng ô OCR đọc đúng) qua các bước đọc + kiểm tra thật của backend. */
function readBack(sheet: LabSheet) {
    const cells = sheet.rows.flatMap((r, i) => row(200 + i * 60, [r.label, r.flag ? `${r.valueText} ${r.flag}` : r.valueText, r.unit, r.referenceText]));
    const headerLines = headerCells(sheet.fullName, sheet.birthYear);
    const header = readHeader(headerLines, new Date('2026-12-20Z'), sheet.birthYear);
    const tableLines = [...row(150, ['Tên xét nghiệm', 'Kết quả', 'Đơn vị', 'Khoảng tham chiếu']), ...cells];
    const { parsed, unconfirmed } = toParsedSheet(extractLocalRows(tableLines), header, headerLines, tableLines, sheet.gender);
    const result = validateBloodLabSheet(parsed, {
        patient: { fullName: sheet.fullName, dateOfBirth: new Date(Date.UTC(sheet.birthYear, 0, 1)), gender: sheet.gender },
        normalBands: new Map(sheet.rows.map((r) => [r.code, { min: r.referenceMin, max: r.referenceMax }])), ocrAvgConfidence: 95, imageUsedByOtherTask: false,
    });
    return { parsed, unconfirmed, result };
}

describe('WF-03 / Blood OCR — bộ sinh phiếu xét nghiệm', () => {
    it('đủ 13 chỉ số mà OCR nhận diện, kèm họ tên / giới tính / năm sinh', async () => {
        const sheet = await buildLabSheet(MALE);
        expect(sheet.rows.map((r) => r.code).sort()).toEqual([...PANEL_CODES].sort());
        expect(sheet).toMatchObject({ fullName: 'Nguyễn Văn An', gender: 'male', birthYear: 1968, age: 58 });
    });

    // Số đối chiếu chép từ seed 20: nếu bác sĩ đổi ngưỡng trong seed thì cập nhật ở đây.
    it('ngưỡng in trên phiếu đúng seed, theo giới và tuổi', async () => {
        expect(refs(await buildLabSheet(MALE))).toMatchObject({
            HGB: '13.2 - 16.6', PLT: '135 - 317', WBC: '3.4 - 9.6', K: '3.6 - 5.2', CREA: '0.74 - 1.35',
            HSTNT: '<= 15', NTPROBNP: '<= 88', HDLC: '>= 40', TC: '<= 199',
        });
        expect(refs(await buildLabSheet(FEMALE))).toMatchObject({
            HGB: '11.6 - 15.0', PLT: '157 - 371', CREA: '0.59 - 1.04', HSTNT: '<= 10', HDLC: '>= 50',
        });
    });

    it.each(['normal', 'abnormal', 'critical'] as Scenario[])('kịch bản %s: mức nguy cơ và cờ H/L nhất quán', async (scenario) => {
        for (const person of [MALE, FEMALE]) {
            const { rows } = await buildLabSheet({ ...person, scenario });
            const off = rows.filter((r) => r.riskLevel !== 'normal');
            expect(off.map((r) => r.code).length).toBe(scenario === 'normal' ? 0 : 4);
            rows.forEach((r) => expect(r.flag === null).toBe(r.riskLevel === 'normal'));
            if (scenario === 'critical') expect(rows.find((r) => r.code === 'K')!.riskLevel).toBe('critical');
        }
    });

    it.each(['normal', 'abnormal', 'critical'] as Scenario[])('phiếu %s đọc lại được đủ 13 giá trị, đúng bệnh nhân', async (scenario) => {
        for (const person of [MALE, FEMALE]) {
            const sheet = await buildLabSheet({ ...person, scenario });
            const { result, unconfirmed } = readBack(sheet);
            expect(unconfirmed).toEqual([]);
            expect(result).toMatchObject({ accepted: true, patientCheck: { status: 'match' } });
            expect(Object.fromEntries(result.fields.map((f) => [f.parameterCode, f.valueNumeric]))).toEqual(
                Object.fromEntries(sheet.rows.map((r) => [r.code, r.value])),
            );
        }
    });

    // GIỚI HẠN CỦA SRC: đường huyết nguy kịch thật (>= 501, gấp > 5 lần cận trên) bị loại, KTV phải nhập tay.
    it('GLU 554 mg/dL cao bất thường -> vẫn điền nhưng phải xem lại', async () => {
        const { result } = readBack(await buildLabSheet({ ...MALE, values: { GLU: 554 } }));
        const glu = result.fields.find((f) => f.parameterCode === 'GLU')!;
        expect(glu).toMatchObject({ valueNumeric: 554, status: 'needs_review' });
        expect(glu.issues.map((i) => i.code)).toContain('POSSIBLE_DECIMAL_LOSS');
    });

    it('cùng seed -> cùng số liệu; ép giá trị được', async () => {
        const a = await buildLabSheet({ ...MALE, seed: 7, values: { K: 6.4 } });
        expect(await buildLabSheet({ ...MALE, seed: 7, values: { K: 6.4 } })).toEqual(a);
        expect(a.rows.find((r) => r.code === 'K')).toMatchObject({ value: 6.4, flag: 'H', riskLevel: 'critical' });
    });

    it('xuất ảnh PNG đủ lớn để OCR', async () => {
        const { png } = await generateLabSheetImage(MALE);
        expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(png.readUInt32BE(16)).toBe(1600);
    });

    // LỖI HIỆN CÓ TRONG SRC: phiếu in giá trị bình thường TRƯỚC kết quả thì cận tham chiếu bị đọc thành kết quả.
    // `it.failing` sẽ báo đỏ khi parser được sửa -> đổi thành `it`.
    it.failing('hàng "tên | <= 199 mg/dL | 164" phải đọc kết quả là 164', () => {
        const [tc] = extractLocalRows(row(200, ['Cholesterol toàn phần', '<= 199 mg/dL', '164']));
        expect(tc.valueText).toBe('164');
    });

    it.each([
        ['dưới 18 tuổi', { birthYear: 2015 }],
        ['thiếu họ tên', { fullName: ' ' }],
        ['giới tính sai', { gender: 'x' as any }],
    ])('từ chối đầu vào: %s', async (_label, over) => {
        await expect(buildLabSheet({ ...MALE, ...over })).rejects.toThrow();
    });
});
