/**
 * WF-03 · OCR THẬT (Tesseract) trên ảnh phiếu do bộ sinh tạo ra. Chạy: npm run test:wf03:real -- lab-sheet
 */
import { parseBloodLabSheet } from '../../../src/modules/lab-test/lab-ocr/blood-lab-sheet.parser';
import { prepareLabSheetImage } from '../../../src/modules/lab-test/lab-ocr/lab-image.util';
import { TesseractOcrEngine } from '../../../src/modules/lab-test/lab-ocr/tesseract-ocr.engine';
import { generateLabSheetImage, Scenario } from '../support/lab-sheet-generator';

jest.setTimeout(600_000);

describe('OCR thật trên phiếu sinh tự động', () => {
    const engine = new TesseractOcrEngine();
    afterAll(() => engine.onModuleDestroy());

    it.each(['normal', 'abnormal', 'critical'] as Scenario[])('%s: ≥11/13 giá trị đúng, không đọc sai', async (scenario) => {
        const { sheet, png } = await generateLabSheetImage({ fullName: 'Nguyễn Văn An', gender: 'male', birthYear: 1968, scenario });
        const image = await prepareLabSheetImage(png);
        const parsed = parseBloodLabSheet(await engine.recognize(image.processed), { patientGender: 'male' });

        const expected = new Map(sheet.rows.map((r) => [r.code as string, r.value]));
        const read = parsed.fields.filter((f) => expected.has(f.parameterCode));
        const wrong = read.filter((f) => f.value !== expected.get(f.parameterCode)).map((f) => `${f.parameterCode}=${f.value}`);
        console.log(`      [OCR ${scenario}] đúng ${read.length - wrong.length}/13; sai: ${wrong.join(', ') || 'không'}`);
        expect(wrong).toEqual([]);
        expect(read.length).toBeGreaterThanOrEqual(11);
    });
});
