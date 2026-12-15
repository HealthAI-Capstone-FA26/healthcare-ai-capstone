import { join } from 'path';
import { readFileSync } from 'fs';
import { TesseractOcrEngine } from '../../src/modules/lab-test/lab-ocr/tesseract-ocr.engine';
import { prepareLabSheetImage } from '../../src/modules/lab-test/lab-ocr/lab-image.util';
import { parseBloodLabSheet } from '../../src/modules/lab-test/lab-ocr/blood-lab-sheet.parser';

/** OCR THẬT (Tesseract + tessdata vie/eng trong assets/) trên ảnh phiếu mẫu tổng hợp. */
describe('OCR thật trên ảnh phiếu mẫu', () => {
    const engine = new TesseractOcrEngine();
    afterAll(() => engine.onModuleDestroy());

    it('đọc đúng header + các chỉ số (kể cả dấu phẩy thập phân)', async () => {
        const img = await prepareLabSheetImage(readFileSync(join(__dirname, '../fixtures/blood-lab-sheet-sample.png')));
        const doc = await engine.recognize(img.processed);
        const p = parseBloodLabSheet(doc, { patientGender: 'male' });
        const byCode = Object.fromEntries(p.fields.map((f) => [f.parameterCode, f]));
        expect(p.patient.name).toBe('nguyen van an');
        expect(p.patient.dateOfBirthYear).toBe(1968);
        expect(p.sheetDate).toBe('2026-12-12');
        expect(byCode.WBC.value).toBe(7.85);
        expect(byCode.HGB.value).toBe(11.2);
        expect(byCode.HGB.sheetFlag).toBe('L');
        expect(byCode.GLU.value).toBe(7.2);
        expect(byCode.GLU.rawUnit).toBe('mmol/L');
        expect(byCode.NTPROBNP.value).toBe(850);
        expect(p.regions.table).not.toBeNull();
    }, 120000);

    const EXPECT: Record<string, number> = { WBC: 8.95, HGB: 13.1, PLT: 317, GLU: 130, CREA: 1.22, TC: 217, TG: 186, HDLC: 37, LDLC: 143, NA: 133, K: 4.6, HSTNT: 32, NTPROBNP: 1450 };

    it.each([['vn-sheet-layout-a-clean.png', 11], ['vn-sheet-layout-b-degraded.jpg', 11]])(
        'phiếu layout VN %s: ≥%i/13 chỉ số đúng, KHÔNG có giá trị sai, CK-MB/eGFR/số tuyệt đối bị bỏ qua',
        async (file, minFilled) => {
            const { validateBloodLabSheet } = await import('../../src/modules/lab-test/lab-ocr/blood-lab-sheet.validator');
            const img = await prepareLabSheetImage(readFileSync(join(__dirname, '../fixtures', file)));
            const doc = await engine.recognize(img.processed);
            const sheet = parseBloodLabSheet(doc, { patientGender: 'male' });
            const v = validateBloodLabSheet(sheet, {
                patient: { fullName: 'Trần Minh Hoàng', dateOfBirth: new Date('1961-05-02T00:00:00Z'), gender: 'male' },
                orderedAt: new Date('2026-12-12T00:00:00Z'), now: new Date('2026-12-12T05:00:00Z'),
                normalBands: new Map(), ocrAvgConfidence: doc.avgConfidence, imageUsedByOtherTask: false,
            });
            expect(v.accepted).toBe(true);
            const filled = v.fields.filter((f) => f.valueNumeric !== null);
            expect(filled.length).toBeGreaterThanOrEqual(minFilled);
            // an toàn quan trọng hơn độ phủ: mọi giá trị ĐÃ điền phải đúng
            for (const f of filled) if (f.parameterCode in EXPECT) expect(f.valueNumeric).toBe(EXPECT[f.parameterCode]);
            expect(v.fields.some((f) => ['CKMB', 'EGFR', 'NEUT', 'RBC', 'HCT', 'URE', 'CL'].includes(f.parameterCode))).toBe(false);
        }, 180000);

    it('từ chối ảnh quá nhỏ', async () => {
        const sharp = require('sharp');
        const tiny = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#fff' } }).png().toBuffer();
        await expect(prepareLabSheetImage(tiny)).rejects.toThrow(/quá nhỏ/);
    });
});
