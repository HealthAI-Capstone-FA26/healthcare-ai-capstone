import { join } from 'path';
import { readFileSync } from 'fs';
import sharp = require('sharp');
import { ChestXrayFeatures, prepareXrayImage } from '../../src/modules/lab-test/lab-ocr/chest-xray-image.analyzer';
import { runChestXrayPipeline } from '../../src/modules/lab-test/lab-ocr/chest-xray.pipeline';
import { validateChestXray, XrayContext } from '../../src/modules/lab-test/lab-ocr/chest-xray.validator';
import { TesseractOcrEngine } from '../../src/modules/lab-test/lab-ocr/tesseract-ocr.engine';
import { OcrDocument } from '../../src/modules/lab-test/lab-ocr/lab-ocr.types';

const goodFeatures: ChestXrayFeatures = {
    width: 2000, height: 2000, aspect: 1, chromaFraction: 0, whiteFraction: 0.002, darkFraction: 0.05, mean: 128, std: 60,
    symmetry: 0.8, lungContrast: 1.6, lungContrastMin: 1.4, lungBalance: 0.2, darkCorners: 0, lateralFill: 1, diaphragmStep: 1.5,
};
const ctx = (over: Partial<XrayContext> = {}): XrayContext => ({
    patient: { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1968-03-15T00:00:00Z'), gender: 'male' },
    imageUsedByOtherTask: false, ...over,
});
const word = (text: string, conf = 90) => ({ text, confidence: conf, bbox: { x0: 0, y0: 0, x1: 10, y1: 10 } });
const doc = (lines: string[], conf = 90): OcrDocument => ({
    text: lines.join('\n'), avgConfidence: conf, width: 2000, height: 2000,
    lines: lines.map((t, i) => ({ text: t, confidence: conf, bbox: { x0: 0, y0: i * 20, x1: 500, y1: i * 20 + 15 }, words: t.split(' ').map((w) => word(w, conf)) })),
});

describe('validateChestXray (thuần hàm)', () => {
    it('ảnh có cấu trúc ngực thẳng, không chữ: đạt (view unknown)', () => {
        const r = validateChestXray(goodFeatures, doc([]), ctx());
        expect(r.accepted).toBe(true);
        expect(r.view).toBe('unknown');
    });

    it('marker PA + CHEST làm tăng điểm và nhận view', () => {
        const base = validateChestXray(goodFeatures, doc([]), ctx());
        const r = validateChestXray(goodFeatures, doc(['PA', 'CHEST ERECT']), ctx());
        expect(r.accepted).toBe(true);
        expect(r.view).toBe('PA');
        expect(r.score).toBeGreaterThan(base.score);
    });

    it('ảnh màu KHÔNG bị từ chối: chuyển xám và báo COLOR_CONVERTED; từ chối trang tài liệu, nhiều dòng chữ', () => {
        const colour = validateChestXray({ ...goodFeatures, chromaFraction: 0.8 }, doc([]), ctx({ wasColor: true }));
        expect(colour.accepted).toBe(true);
        expect(colour.issues.some((i) => i.code === 'COLOR_CONVERTED')).toBe(true);
        expect(validateChestXray({ ...goodFeatures, whiteFraction: 0.9 }, doc([]), ctx()).rejectCode).toBe('DOCUMENT_LIKE');
        const lines = Array.from({ length: 14 }, () => 'Kết quả xét nghiệm của bệnh nhân hôm nay');
        expect(validateChestXray(goodFeatures, doc(lines), ctx()).rejectCode).toBe('DOCUMENT_LIKE');
    });

    it('từ chối bộ phận khác, CT/MRI, tư thế nghiêng', () => {
        expect(validateChestXray(goodFeatures, doc(['KNEE', 'AP']), ctx()).rejectCode).toBe('WRONG_BODY_PART');
        expect(validateChestXray(goodFeatures, doc(['WW:1500', 'WL:-600', 'Axial']), ctx()).rejectCode).toBe('WRONG_MODALITY');
        expect(validateChestXray(goodFeatures, doc(['CHEST', 'LATERAL']), ctx()).rejectCode).toBe('LATERAL_VIEW');
    });

    it('chữ OCR độ tin cậy thấp (nhiễu từ vân ảnh) bị bỏ qua, không gây từ chối nhầm', () => {
        const noisy: OcrDocument = { ...doc([]), lines: [{ text: 'knee ct', confidence: 30, bbox: { x0: 0, y0: 0, x1: 1, y1: 1 }, words: [word('knee', 30), word('CT', 20)] }] };
        expect(validateChestXray(goodFeatures, noisy, ctx()).accepted).toBe(true);
    });

    it('từ chối phim không có cấu trúc ngực (nghiêng/bộ phận khác/ảnh tự nhiên), cho phép khi chữ xác nhận mạnh', () => {
        const bad = { ...goodFeatures, symmetry: 0.05, lungContrastMin: -0.1, lungContrast: 0 };
        expect(validateChestXray(bad, doc([]), ctx()).rejectCode).toBe('NOT_CHEST_STRUCTURE');
        const weak = { ...goodFeatures, symmetry: 0.25, lungContrastMin: 0.15 };
        expect(validateChestXray(weak, doc([]), ctx()).rejectCode).toBe('NOT_CHEST_STRUCTURE');
        expect(validateChestXray(weak, doc(['PA', 'CHEST']), ctx()).accepted).toBe(true);
    });

    it('ảnh đã xoay: báo IMAGE_ROTATED và dùng ngưỡng cấu trúc chặt hơn', () => {
        const r = validateChestXray(goodFeatures, doc([]), ctx({ rotationDeg: 90 }));
        expect(r.accepted).toBe(true);
        expect(r.issues.some((i) => i.code === 'IMAGE_ROTATED')).toBe(true);
        // đạt ngưỡng thường (0.25) nhưng không đạt ngưỡng của ảnh phải xoay (0.3)
        const marginal = { ...goodFeatures, symmetry: 0.27, lungContrastMin: 0.27 };
        expect(validateChestXray(marginal, doc([]), ctx({ rotationDeg: 0 })).accepted).toBe(true);
        expect(validateChestXray(marginal, doc([]), ctx({ rotationDeg: 90 })).rejectCode).toBe('NOT_CHEST_STRUCTURE');
    });

    it('đối chiếu bệnh nhân / ảnh trùng (không còn kiểm tra ngày chụp)', () => {
        expect(validateChestXray(goodFeatures, doc(['Họ tên: TRẦN THỊ BÌNH']), ctx()).rejectCode).toBe('PATIENT_MISMATCH');
        expect(validateChestXray(goodFeatures, doc(['Họ tên: NGUYỄN VĂN AN', 'Năm sinh: 1968', 'PA']), ctx()).accepted).toBe(true);
        expect(validateChestXray(goodFeatures, doc(['Ngày chụp: 01/01/2000', 'PA']), ctx()).accepted).toBe(true);
        expect(validateChestXray(goodFeatures, doc([]), ctx({ imageUsedByOtherTask: true })).rejectCode).toBe('DUPLICATE_IMAGE');
    });

    it('nền đen nhiều góc, không có chữ xác nhận: chấp nhận nhưng cảnh báo CT_SUSPECT', () => {
        const r = validateChestXray({ ...goodFeatures, darkCorners: 3 }, doc([]), ctx());
        expect(r.accepted).toBe(true);
        expect(r.issues.some((i) => i.code === 'CT_SUSPECT')).toBe(true);
    });
});

/** Ảnh thật (NIH ChestX-ray14) + ảnh tổng hợp, qua đúng chuỗi của service: màu→xám · thử góc xoay · OCR · validator. */
describe('xác thực ảnh X-quang — ảnh thật', () => {
    const engine = new TesseractOcrEngine();
    afterAll(() => engine.onModuleDestroy());
    const run = (buf: Buffer) => runChestXrayPipeline(buf, engine, { patient: ctx().patient });

    it.each(['cxr-nih-00000001.png', 'cxr-nih-00027426.png'])('phim ngực thẳng thật %s được chấp nhận', async (f) => {
        const r = await run(readFileSync(join(__dirname, '../fixtures', f)));
        expect(r.verdict.accepted).toBe(true);
    }, 120000);

    it('trang phiếu xét nghiệm bị từ chối (DOCUMENT_LIKE)', async () => {
        const r = await run(readFileSync(join(__dirname, '../fixtures/vn-sheet-layout-a-clean.png')));
        expect(r.verdict.accepted).toBe(false);
        expect(r.verdict.rejectCode).toBe('DOCUMENT_LIKE');
    }, 120000);

    it('ảnh màu phẳng và ảnh nhiễu bị từ chối vì không có cấu trúc ngực', async () => {
        const color = await sharp({ create: { width: 1000, height: 1000, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer();
        const rc = await run(color);
        expect(rc.verdict.accepted).toBe(false);
        expect(rc.verdict.issues.some((i) => i.code === 'COLOR_CONVERTED')).toBe(true);
        const raw = Buffer.alloc(1000 * 1000);
        for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(Math.random() * 256);
        const noise = await sharp(raw, { raw: { width: 1000, height: 1000, channels: 1 } }).png().toBuffer();
        expect((await run(noise)).verdict.accepted).toBe(false);
    }, 180000);

    it('ảnh quá nhỏ bị chặn trước khi OCR', async () => {
        const tiny = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#888' } }).png().toBuffer();
        await expect(prepareXrayImage(tiny)).rejects.toThrow(/quá nhỏ/);
    });
});
