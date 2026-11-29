import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import { AppController } from '../../src/app.controller';
import { AppService } from '../../src/app.service';
import {
    LIMITS, MAX_DOWNTIME_MIN, TOTAL_PINGS, Verdict,
    aiFailurePassed, buildIncidentLog, calcAvailability, calcMttr, collectCoreSpecs, countOpenCriticalDefects,
    formatReport, isAvailabilityOk, isMttrOk, runCoreWorkflowTests, CoreRun, Incident,
} from './helpers/reliability-metrics';

/**
 * NFR-2 · RELIABILITY (non-functional)  — cam kết Review 2
 *   Threshold : Availability >= 98%/month in staging, MTTR < 1 hour, zero open critical defects, AI-failure handling
 *   Method    : Uptime monitor pings the health check every minute; MTTR lấy từ incident log;
 *               critical defects đếm từ core-workflow test runs.
 *
 * Cách đo (chạy: `npm run test:nfr:reliability`):
 *  1) Availability + MTTR: dựng ĐÚNG AppController thật (GET /api/v1/health, không DB, không guard), một "uptime monitor"
 *     ping 1 lần/phút trong 1 THÁNG mô phỏng (30 ngày x 1.440 phút = 43.200 ping HTTP thật, đồng hồ mô phỏng).
 *     Có 3 lần "sập thật" (app.close() -> ping lỗi ECONNREFUSED thật -> khởi động lại app). Monitor tự phát hiện sự cố,
 *     ghi incident log; MTTR tính từ log đó. Thời gian khởi động lại thật (ms) cũng được đo và ghi vào log.
 *  2) Open critical defects: chạy jest con trên toàn bộ unit spec của các luồng cốt lõi; mỗi test fail / suite không chạy được = 1 lỗi.
 *  3) AI-failure handling: 10 kịch bản TC-OBJ03-01..10 (OBJ-03) phải đạt 10/10.
 *
 * Biến môi trường (tuỳ chọn):
 *   RELIABILITY_STAGING_URL        URL health của staging, ví dụ https://staging.example.com/api/v1/health -> thêm probe thật
 *   RELIABILITY_STAGING_PINGS      số ping probe staging (mặc định 30)
 *   RELIABILITY_STAGING_INTERVAL_MS khoảng cách ping probe (mặc định 1000)
 *   RELIABILITY_CORE_SPEC_DIRS     giới hạn thư mục con của test/ cho jest con, ví dụ "vitals,lab-test"
 *   RELIABILITY_JEST_CONFIG        file config jest cho jest con (mặc định: cấu hình jest trong package.json)
 *   RELIABILITY_TEST_TIMEOUT_MS    timeout mỗi test của jest con (mặc định 60000)
 */

const ROOT = path.resolve(__dirname, '..', '..');
// Để trong thư mục con: log-reporter của repo gộp MỌI *.json trực tiếp trong logs/non-functional/ thành results.csv.
const LOG_DIR = path.join(ROOT, 'logs', 'non-functional', 'reliability');
const SIM_START = new Date(Date.UTC(2026, 10, 1, 0, 0, 0)); // tháng mô phỏng: 01/11/2026 00:00 UTC, 30 ngày

/** 3 lần sập có kế hoạch (startMinute tính từ đầu tháng). */
const DRILLS = [
    { label: 'Day 4 02:10', startMinute: 3 * 1440 + 130, durationMin: 12 },
    { label: 'Day 14 14:00', startMinute: 13 * 1440 + 840, durationMin: 25 },
    { label: 'Day 22 09:30', startMinute: 21 * 1440 + 570, durationMin: 41 },
];
const DRILL_DOWN_MIN = DRILLS.reduce((a, d) => a + d.durationMin, 0);

const STAGING_URL = process.env.RELIABILITY_STAGING_URL;
const STAGING_PINGS = Number(process.env.RELIABILITY_STAGING_PINGS) || 30;
const STAGING_INTERVAL_MS = Number(process.env.RELIABILITY_STAGING_INTERVAL_MS) || 1000;
const CORE_DIRS = (process.env.RELIABILITY_CORE_SPEC_DIRS || '').split(',').map((s) => s.trim()).filter(Boolean);
const JEST_CONFIG = process.env.RELIABILITY_JEST_CONFIG;

// ------------------------------------------------------------------------------------------------ monitor
async function bootHealthApp(port = 0): Promise<{ app: INestApplication; port: number }> {
    // Chỉ AppController: endpoint health thật của hệ thống, không truy vấn DB (xem src/app.controller.ts).
    const moduleRef = await Test.createTestingModule({ controllers: [AppController], providers: [AppService] }).compile();
    const app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1'); // giống src/main.ts
    await app.init();
    await app.listen(port, '127.0.0.1');
    return { app, port: (app.getHttpServer().address() as AddressInfo).port };
}

function ping(port: number, agent: http.Agent, timeoutMs = 2000): Promise<{ ok: boolean; latencyMs: number }> {
    const t0 = performance.now();
    return new Promise((resolve) => {
        const done = (ok: boolean) => resolve({ ok, latencyMs: performance.now() - t0 });
        const req = http.get({ host: '127.0.0.1', port, path: '/api/v1/health', agent, timeout: timeoutMs }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (body += c));
            res.on('end', () => {
                let ok = false;
                try { ok = res.statusCode === 200 && JSON.parse(body).status === 'ok'; } catch { /* body không phải JSON -> lỗi */ }
                done(ok);
            });
        });
        req.on('timeout', () => { req.destroy(); done(false); });
        req.on('error', () => done(false));
    });
}

const percentile = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0; };

// ------------------------------------------------------------------------------------------------ trạng thái dùng chung
const sim: { oks: boolean[]; latencies: number[]; incidents: Incident[]; restartMs: number[] } = { oks: [], latencies: [], incidents: [], restartMs: [] };
let core: CoreRun | undefined;
let staging: { oks: boolean[] } | undefined;
const verdicts: Record<string, Verdict> = {};
const startedAt = new Date();

describe('NFR-2 · Reliability (non-functional)', () => {
    // ---- Bước 1: uptime monitor trên 1 tháng mô phỏng, có 3 lần sập thật
    beforeAll(async () => {
        let { app, port } = await bootHealthApp();
        let agent = new http.Agent({ keepAlive: true });
        let restartT0 = 0;

        for (let minute = 0; minute < TOTAL_PINGS; minute++) {
            const drill = DRILLS.find((d) => d.startMinute === minute);
            if (drill) { agent.destroy(); await app.close(); }                                  // sập thật: cổng đóng
            const recovery = DRILLS.find((d) => d.startMinute + d.durationMin === minute);
            if (recovery) { restartT0 = performance.now(); ({ app } = await bootHealthApp(port)); agent = new http.Agent({ keepAlive: true }); }

            const r = await ping(port, agent);
            sim.oks.push(r.ok);
            if (r.ok) sim.latencies.push(r.latencyMs);
            if (recovery) sim.restartMs.push(performance.now() - restartT0);                  // từ lúc khởi động lại tới ping thành công đầu tiên
        }
        agent.destroy();
        await app.close();
        sim.incidents = buildIncidentLog(sim.oks, SIM_START);
    }, 300_000);

    // ---- Bước 2: core-workflow test runs (jest con) -> critical defects + AI-failure scenarios
    beforeAll(() => {
        const files = collectCoreSpecs(ROOT, CORE_DIRS);
        core = runCoreWorkflowTests(ROOT, files, JEST_CONFIG);
    }, 900_000);

    // ---- Bước 3 (tuỳ chọn): probe staging thật
    beforeAll(async () => {
        if (!STAGING_URL) return;
        const oks: boolean[] = [];
        for (let i = 0; i < STAGING_PINGS; i++) {
            try { const res = await fetch(STAGING_URL, { signal: AbortSignal.timeout(5000) }); oks.push(res.ok); } catch { oks.push(false); }
            if (i < STAGING_PINGS - 1) await new Promise((r) => setTimeout(r, STAGING_INTERVAL_MS));
        }
        staging = { oks };
    }, 600_000);

    afterAll(() => {
        const a = calcAvailability(sim.oks);
        const m = calcMttr(sim.incidents);
        const coreFiles = core?.suites ?? 0;
        const condition =
            `Availability: ${LIMITS.monthDays} days x 24 h x 60 min = ${TOTAL_PINGS.toLocaleString('en-US')} pings (1 ping/min) on GET /api/v1/health, ` +
            `${DRILLS.length} crash drills (${DRILLS.map((d) => d.durationMin).join(', ')} min = ${DRILL_DOWN_MIN} min planned downtime); ` +
            `MTTR: all incidents in the monitor's incident log (${DRILLS.length} expected); ` +
            `Critical defects: every failing test or non-running suite in ${coreFiles} core-workflow unit suites (${core?.tests ?? 0} tests); ` +
            `AI-failure handling: ${LIMITS.aiFailureScenarios} mandatory scenarios TC-OBJ03-01..10`;

        const extra: string[] = [
            `Health ping latency: p50=${percentile(sim.latencies, 50).toFixed(2)} ms, p95=${percentile(sim.latencies, 95).toFixed(2)} ms, max=${Math.max(...sim.latencies, 0).toFixed(2)} ms`,
            `Real restart time after crash (ms): ${sim.restartMs.map((x) => x.toFixed(0)).join(', ') || 'n/a'}`,
            `Core-workflow run: ${core?.executed ? `${core.passed} passed / ${core.failed} failed / ${core.suiteErrors} suite error(s) in ${core.suites} suites` : `NOT EXECUTED - ${core?.note}`}`,
        ];
        if (staging) {
            const s = calcAvailability(staging.oks);
            extra.push(`Staging probe ${STAGING_URL}: ${s.okCount}/${s.total} OK = ${s.pct.toFixed(2)}% (${STAGING_PINGS} pings every ${STAGING_INTERVAL_MS} ms) -> ${isAvailabilityOk(s.pct) ? 'PASS' : 'FAIL'}`);
        }
        const report = formatReport({
            startedAt,
            condition,
            verdicts: ['TC-REL-01', 'TC-REL-02', 'TC-REL-03', 'TC-REL-04'].map((id) => verdicts[id] ?? { name: id, pass: null, detail: 'not executed' }),
            incidents: sim.incidents,
            defects: core?.defects ?? [],
            extra: [...extra, `Self-check (negative controls): ${['TC-REL-05', 'TC-REL-06', 'TC-REL-07'].map((id) => `${id}=${verdicts[id]?.pass === true ? 'PASS' : 'FAIL'}`).join(', ')}`],
        });
        fs.mkdirSync(LOG_DIR, { recursive: true });
        fs.writeFileSync(path.join(LOG_DIR, 'reliability.report.log'), report + '\n', 'utf8');
        fs.writeFileSync(path.join(LOG_DIR, 'reliability.report.json'), JSON.stringify({ startedAt, availability: a, mttr: m, incidents: sim.incidents, core, verdicts, drills: DRILLS }, null, 2), 'utf8');
        process.stdout.write(`\n${report}\n`);
    });

    // ---------------------------------------------------------------------------------------------------- 4 chỉ số cam kết
    it('TC-REL-01 [Availability]: >= 98%/tháng (<= 864/43.200 phút downtime) với ping 1 lần/phút', () => {
        const a = calcAvailability(sim.oks);
        const pass = a.total === TOTAL_PINGS && isAvailabilityOk(a.pct) && a.downMin <= MAX_DOWNTIME_MIN;
        verdicts['TC-REL-01'] = { name: 'Availability', pass, detail: `${a.pct.toFixed(4)}% (${a.okCount}/${a.total} pings OK, downtime ${a.downMin} min, threshold >= ${LIMITS.availabilityMinPct}%)` };
        expect(a.total).toBe(TOTAL_PINGS);
        expect(a.pct).toBeGreaterThanOrEqual(LIMITS.availabilityMinPct);
        expect(a.downMin).toBe(DRILL_DOWN_MIN); // downtime đúng bằng các lần sập có kế hoạch: ngoài ra không có ping lỗi nào
        if (staging) expect(isAvailabilityOk(calcAvailability(staging.oks).pct)).toBe(true);
    });

    it('TC-REL-02 [MTTR]: monitor phát hiện đủ sự cố trong incident log và MTTR < 1 giờ', () => {
        const m = calcMttr(sim.incidents);
        const pass = isMttrOk(m) && m.incidents === DRILLS.length;
        verdicts['TC-REL-02'] = { name: 'MTTR', pass, detail: `${m.mttrMin?.toFixed(2)} min over ${m.incidents} incident(s), max ${m.maxMin?.toFixed(0)} min, unresolved ${m.unresolved} (threshold < ${LIMITS.mttrMaxMin} min)` };
        expect(m.incidents).toBe(DRILLS.length);
        expect(m.unresolved).toBe(0);
        expect(m.mttrMin!).toBeLessThan(LIMITS.mttrMaxMin);
        expect(sim.incidents.map((i) => i.durationMin)).toEqual(DRILLS.map((d) => d.durationMin));
        sim.restartMs.forEach((ms) => expect(ms).toBeLessThan(LIMITS.mttrMaxMin * 60_000)); // thời gian khởi động lại thật cũng phải < 1 giờ
    });

    it('TC-REL-03 [Open critical defects]: 0 lỗi nghiêm trọng từ core-workflow test runs', () => {
        const n = core ? countOpenCriticalDefects(core) : Number.POSITIVE_INFINITY;
        const pass = n === LIMITS.maxOpenCriticalDefects;
        verdicts['TC-REL-03'] = { name: 'Open critical defects', pass, detail: `${Number.isFinite(n) ? n : 'unknown (core run not executed)'} (threshold = ${LIMITS.maxOpenCriticalDefects}; ${core?.tests ?? 0} tests, ${core?.suites ?? 0} suites)` };
        expect(core?.executed).toBe(true);
        expect(core!.defects).toEqual([]);
        expect(n).toBe(LIMITS.maxOpenCriticalDefects);
    });

    it('TC-REL-04 [AI-failure handling]: 10/10 kịch bản lỗi AI không làm dừng luồng ngoại trú', () => {
        const passed = core ? aiFailurePassed(core) : 0;
        const pass = passed === LIMITS.aiFailureScenarios && core?.aiScenarios.length === LIMITS.aiFailureScenarios;
        verdicts['TC-REL-04'] = { name: 'AI-failure handling', pass, detail: `${passed}/${LIMITS.aiFailureScenarios} scenarios passed (TC-OBJ03-01..10)` };
        expect(core?.aiScenarios).toHaveLength(LIMITS.aiFailureScenarios);
        expect(passed).toBe(LIMITS.aiFailureScenarios);
    });

    // ---------------------------------------------------------------------------------------------------- negative controls
    // Chứng minh bộ đo KHÔNG "pass giả": với dữ liệu xấu, chính các hàm tính toán phải báo vi phạm.
    it('TC-REL-05 [self-check]: sập 900 phút/tháng => availability 97,92% bị đánh trượt', () => {
        const oks = Array.from({ length: TOTAL_PINGS }, (_, i) => !(i >= 1000 && i < 1900));
        const a = calcAvailability(oks);
        const pass = !isAvailabilityOk(a.pct) && a.downMin > MAX_DOWNTIME_MIN;
        verdicts['TC-REL-05'] = { name: 'negative control availability', pass, detail: `${a.pct.toFixed(2)}% must be rejected` };
        expect(a.pct).toBeCloseTo(97.9167, 3);
        expect(isAvailabilityOk(a.pct)).toBe(false);
    });

    it('TC-REL-06 [self-check]: sự cố 90 phút hoặc chưa khắc phục => MTTR bị đánh trượt', () => {
        const slow = buildIncidentLog(Array.from({ length: 200 }, (_, i) => !(i >= 10 && i < 100)), SIM_START);
        const open = buildIncidentLog(Array.from({ length: 200 }, (_, i) => i < 150), SIM_START);
        const pass = !isMttrOk(calcMttr(slow)) && !isMttrOk(calcMttr(open));
        verdicts['TC-REL-06'] = { name: 'negative control MTTR', pass, detail: `slow MTTR=${calcMttr(slow).mttrMin} min, unresolved=${calcMttr(open).unresolved} must be rejected` };
        expect(calcMttr(slow).mttrMin).toBe(90);
        expect(isMttrOk(calcMttr(slow))).toBe(false);
        expect(isMttrOk(calcMttr(open))).toBe(false);
    });

    it('TC-REL-07 [self-check]: core run không chạy được / có test fail => KHÔNG được tính là "0 lỗi"', () => {
        const base: CoreRun = { executed: true, exitCode: 1, suites: 1, tests: 1, passed: 0, failed: 1, suiteErrors: 0, defects: [{ file: 'x', test: 'y', message: 'z' }], aiScenarios: [], note: '' };
        const pass = countOpenCriticalDefects(base) === 1 && countOpenCriticalDefects({ ...base, executed: false, defects: [] }) === Number.POSITIVE_INFINITY;
        verdicts['TC-REL-07'] = { name: 'negative control critical defects', pass, detail: 'failing run => 1, not-executed run => unknown (never 0)' };
        expect(countOpenCriticalDefects(base)).toBe(1);
        expect(countOpenCriticalDefects({ ...base, executed: false, defects: [] })).toBe(Number.POSITIVE_INFINITY);
    });
});