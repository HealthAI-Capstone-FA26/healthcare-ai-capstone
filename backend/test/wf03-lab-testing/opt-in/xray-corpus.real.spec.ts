import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { runChestXrayPipeline } from '../../../src/modules/lab-test/lab-ocr/chest-xray.pipeline';
import { TesseractOcrEngine } from '../../../src/modules/lab-test/lab-ocr/tesseract-ocr.engine';

/**
 * Bộ ảnh ngoài (không đóng gói trong repo): XRAY_CORPUS_DIR=<thư mục có manifest.json> — dựng bằng test/fixtures/xray-corpus/build-xray-corpus.py
 * (X-quang ngực thật PA/AP + biến thể xoay/màu/nén/chữ; X-quang tay/cổ tay, phim nghiêng, CT, ảnh thường làm ca âm tính).
 * Cũng dùng để thử phim PACS thật của cơ sở: tạo manifest cùng định dạng [{file,label:'chest'|'not_chest',group}].
 * Ngưỡng: ≥90% ảnh ngực được chấp nhận; 100% ảnh KHÔNG phải ngực (trừ nhóm 'ct_chest' — giới hạn đã biết) bị từ chối.
 */
const dir = process.env.XRAY_CORPUS_DIR;
jest.setTimeout(3_600_000);

describe('corpus X-quang ngoài', () => {
    beforeAll(() => {
        if (!dir || !existsSync(join(dir, 'manifest.json'))) throw new Error('Đặt XRAY_CORPUS_DIR tới thư mục có manifest.json (xem build-xray-corpus.py)');
    });

    it('độ chính xác theo nhóm', async () => {
        const manifest: { file: string; label: 'chest' | 'not_chest'; group: string }[] = JSON.parse(readFileSync(join(dir!, 'manifest.json'), 'utf-8'));
        const engine = new TesseractOcrEngine();
        const patient = { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1968-03-15T00:00:00Z'), gender: 'male' };
        const stats: Record<string, { ok: number; n: number }> = {};
        const wrong: string[] = [];
        for (const m of manifest) {
            let accepted = false;
            try {
                accepted = (await runChestXrayPipeline(readFileSync(join(dir!, m.file)), engine, { patient })).verdict.accepted;
            } catch {
                accepted = false; // ảnh quá nhỏ/hỏng bị chặn = từ chối
            }
            const ok = (m.label === 'chest') === accepted;
            (stats[m.group] ??= { ok: 0, n: 0 }).n++;
            if (ok) stats[m.group].ok++;
            else if (m.group !== 'ct_chest') wrong.push(`${m.group}/${m.file}`);
        }
        await engine.onModuleDestroy();
        // eslint-disable-next-line no-console
        console.table(Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, `${v.ok}/${v.n}`])));
        const chest = Object.entries(stats).filter(([k]) => k.startsWith('chest'));
        const chestOk = chest.reduce((a, [, v]) => a + v.ok, 0), chestN = chest.reduce((a, [, v]) => a + v.n, 0);
        expect(chestOk / chestN).toBeGreaterThanOrEqual(0.9);
        expect(wrong.filter((w) => !w.startsWith('chest'))).toEqual([]);
    });
});
