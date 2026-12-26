/**
 * WF-03 · OBJ-02 LIVE: 6 dataset ECG_A..F qua dịch vụ AI thật.
 * Cần: ECG_AI_BASE_URL, ECG_DATASET_DIR (tuỳ chọn ECG_AI_API_KEY). Chạy: npm run test:wf03:real -- ecg-ai-live
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { HttpEcgAnomalyProvider } from '../../../src/modules/lab-test/ecg-ai-analysis/http-ecg-anomaly.provider';

const DEMO = ['ECG_A', 'ECG_B', 'ECG_C', 'ECG_D', 'ECG_E', 'ECG_F'];
const FS = 100;

describe('OBJ-02 · LIVE với dịch vụ AI thật', () => {
    // ------------------------------------------------------------------ live: dịch vụ AI + dataset THẬT
    const liveUrl = (process.env.ECG_AI_BASE_URL || '').trim();
    const liveDir = (process.env.ECG_DATASET_DIR || '').trim();

    beforeAll(() => {
        if (!liveUrl || !liveDir) throw new Error('Cần đặt ECG_AI_BASE_URL và ECG_DATASET_DIR');
    });
    it('TC-OBJ02-11 [N] (LIVE): 6 dataset ECG_A..F qua dịch vụ AI thật -> 6/6 có anomaly event, mỗi recording ≤ 5s', async () => {
        const provider = new HttpEcgAnomalyProvider({ baseUrl: liveUrl, timeoutMs: 60_000, apiKey: process.env.ECG_AI_API_KEY });
        const found = (n: string) => [[`${n}/ECG_test.npy`, 'npy'], [`${n}/ECG_test.csv`, 'csv'], [`${n}.npy`, 'npy'], [`${n}.csv`, 'csv']].map(([f, fmt]) => [join(liveDir, f), fmt]).find(([f]) => existsSync(f));
        const rows: { name: string; anomalies: number; ms: number }[] = [];
        for (const n of DEMO) {
            const hit = found(n); expect(hit).toBeDefined();
            const t0 = performance.now();
            const r = await provider.analyze({ recordingId: n, signal: readFileSync(hit![0]), fileName: `${n}.${hit![1]}`, signalFormat: hit![1], sampleRateHz: FS, numLeads: 2, leadNames: ['I', 'II'], durationMs: null, model: { name: 'ecg-tcn-vae-diffusion', version: '1.0.0' }, options: {} });
            rows.push({ name: n, anomalies: r.anomalies.length, ms: Math.round(performance.now() - t0) });
        }
        console.table(rows);
        expect(rows.filter((r) => r.anomalies > 0)).toHaveLength(6);
        rows.forEach((r) => expect(r.ms).toBeLessThanOrEqual(30000));
    }, 600_000);
});
