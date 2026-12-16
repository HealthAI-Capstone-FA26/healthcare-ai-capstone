import { join } from 'path';
import { readFileSync } from 'fs';
import sharp = require('sharp');
import { runChestXrayPipeline } from '../../src/modules/lab-test/lab-ocr/chest-xray.pipeline';
import { TesseractOcrEngine } from '../../src/modules/lab-test/lab-ocr/tesseract-ocr.engine';

/**
 * 30 ca kiểm thử chạy ngay trong repo, sinh từ 2 phim ngực thật (NIH ChestX-ray14, CC0) + ảnh tổng hợp.
 * Mỗi ca đi qua đúng chuỗi của service: ảnh màu→xám · thử nhiều góc xoay · OCR · validator.
 * Bộ lớn hơn (>100 ca, gồm X-quang tay/cổ tay thật, phim nghiêng, CT) dựng bằng test/fixtures/xray-corpus/build-xray-corpus.py
 * và chạy bằng xray-corpus.spec.ts (đặt XRAY_CORPUS_DIR).
 */
jest.setTimeout(900000);

const FIX = join(__dirname, '../fixtures');
const patient = { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1968-03-15T00:00:00Z'), gender: 'male' };
const engine = new TesseractOcrEngine();
afterAll(() => engine.onModuleDestroy());

const SRC = ['cxr-nih-00000001.png', 'cxr-nih-00027426.png'];
/** phóng lên 1024px để mọi biến thể (kể cả thu nhỏ 50%) vẫn ≥ 400px */
const base = (f: string) => sharp(readFileSync(join(FIX, f))).greyscale().resize(1024, 1024).png().toBuffer();

const burn = (buf: Buffer, lines: string[]) => {
    const svg = `<svg width="1024" height="1024" xmlns="http://www.w3.org/2000/svg">${lines
        .map((t, i) => `<text x="24" y="${52 + i * 44}" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold" fill="#ebebeb">${t}</text>`)
        .join('')}</svg>`;
    return sharp(buf).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toBuffer();
};

type Make = (b: Buffer) => Promise<Buffer>;
const variants: Record<string, Make> = {
    original: async (b) => b,
    rotate90: (b) => sharp(b).rotate(90).png().toBuffer(),
    rotate180: (b) => sharp(b).rotate(180).png().toBuffer(),
    rotate270: (b) => sharp(b).rotate(270).png().toBuffer(),
    'tilt+7': (b) => sharp(b).rotate(7, { background: '#000' }).png().toBuffer(),
    'tilt-7': (b) => sharp(b).rotate(-7, { background: '#000' }).png().toBuffer(),
    'sepia-colour': (b) => sharp(b).tint({ r: 255, g: 210, b: 150 }).jpeg({ quality: 90 }).toBuffer(),
    'blue-colour': (b) => sharp(b).tint({ r: 120, g: 160, b: 255 }).jpeg({ quality: 90 }).toBuffer(),
    'low-jpeg-q30': (b) => sharp(b).jpeg({ quality: 30 }).toBuffer(),
    'half-size-512': (b) => sharp(b).resize(512, 512).png().toBuffer(),
    'cropped-edges': (b) => sharp(b).extract({ left: 80, top: 50, width: 944, height: 974 }).png().toBuffer(),
    'low-contrast': (b) => sharp(b).linear(0.45, 70).png().toBuffer(),
    'burned-text-PA': (b) => burn(b, ['PA ERECT', 'CHEST']),
    'rotate90+colour': async (b) => sharp(await sharp(b).tint({ r: 200, g: 255, b: 200 }).png().toBuffer()).rotate(90).jpeg().toBuffer(),
    'rotate180+jpeg': async (b) => sharp(await sharp(b).rotate(180).png().toBuffer()).jpeg({ quality: 40 }).toBuffer(),
};

describe('X-quang ngực thật + biến thể phải được CHẤP NHẬN (ảnh màu→xám, xoay, nén, cắt…)', () => {
    const cases: [string, string][] = [];
    for (const src of SRC) for (const v of Object.keys(variants)) cases.push([src.replace('cxr-nih-', '').replace('.png', ''), v]);
    it.each(cases)('%s — %s', async (name, variant) => {
        const src = SRC.find((s) => s.includes(name))!;
        const img = await variants[variant](await base(src));
        const r = await runChestXrayPipeline(img, engine, { patient });
        expect({ accepted: r.verdict.accepted, code: r.verdict.rejectCode, rot: r.rotationDeg }).toMatchObject({ accepted: true });
        if (variant.startsWith('rotate90') || variant.startsWith('rotate270') || variant === 'rotate180') {
            expect(Math.abs(r.rotationDeg)).toBeGreaterThanOrEqual(80); // hệ thống tự tìm lại hướng
        }
        if (variant.includes('colour')) expect(r.verdict.issues.some((i) => i.code === 'COLOR_CONVERTED')).toBe(true);
    });
});

describe('Ảnh KHÔNG phải X-quang ngực phải bị TỪ CHỐI', () => {
    const synth = async (kind: string): Promise<Buffer> => {
        const W = 1024;
        if (kind === 'blood-sheet') return readFileSync(join(FIX, 'vn-sheet-layout-a-clean.png'));
        if (kind === 'flat-colour') return sharp({ create: { width: W, height: W, channels: 3, background: { r: 30, g: 120, b: 200 } } }).jpeg().toBuffer();
        if (kind === 'pure-black') return sharp({ create: { width: W, height: W, channels: 3, background: '#000' } }).png().toBuffer();
        if (kind === 'pure-white') return sharp({ create: { width: W, height: W, channels: 3, background: '#fff' } }).png().toBuffer();
        if (kind === 'noise') {
            const raw = Buffer.alloc(W * W);
            for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(Math.random() * 256);
            return sharp(raw, { raw: { width: W, height: W, channels: 1 } }).png().toBuffer();
        }
        if (kind === 'colour-blobs') {
            const svg = `<svg width="${W}" height="${W}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#2a6"/><circle cx="300" cy="350" r="220" fill="#e33"/><circle cx="720" cy="620" r="260" fill="#33e"/><rect x="100" y="700" width="500" height="200" fill="#fd2"/></svg>`;
            return sharp(Buffer.from(svg)).jpeg().toBuffer();
        }
        // 'hand-like': mô phỏng X-quang bộ phận khác — nền đen, vài khối sáng thon dài (KHÔNG phải ảnh y khoa thật; ảnh tay thật nằm trong bộ corpus ngoài)
        const svg = `<svg width="${W}" height="${W}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#050505"/>${[300, 400, 500, 600, 700]
            .map((x, i) => `<rect x="${x - 30}" y="${120 + Math.abs(i - 2) * 50}" width="60" height="420" rx="30" fill="#b8b8b8"/>`)
            .join('')}<rect x="270" y="520" width="480" height="380" rx="120" fill="#9a9a9a"/></svg>`;
        return sharp(Buffer.from(svg)).blur(6).png().toBuffer();
    };
    it.each(['blood-sheet', 'flat-colour', 'pure-black', 'pure-white', 'noise', 'colour-blobs', 'hand-like'])('%s', async (kind) => {
        const r = await runChestXrayPipeline(await synth(kind), engine, { patient });
        expect(r.verdict.accepted).toBe(false);
    });

    it('ảnh có chữ KNEE / CT (WW, WL) bị từ chối dù cấu trúc giống phim ngực', async () => {
        const b = await base(SRC[0]);
        const knee = await runChestXrayPipeline(await burn(b, ['KNEE', 'AP']), engine, { patient });
        expect(knee.verdict.rejectCode).toBe('WRONG_BODY_PART');
        const ct = await runChestXrayPipeline(await burn(b, ['WW: 1500', 'WL: -600', 'Axial']), engine, { patient });
        expect(ct.verdict.rejectCode).toBe('WRONG_MODALITY');
    });

    it('ảnh có tên bệnh nhân khác bị từ chối (PATIENT_MISMATCH)', async () => {
        const r = await runChestXrayPipeline(await burn(await base(SRC[0]), ['Ho ten: TRAN THI BINH', 'PA']), engine, { patient });
        expect(r.verdict.rejectCode).toBe('PATIENT_MISMATCH');
    });
});
