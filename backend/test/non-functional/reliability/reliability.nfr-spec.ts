import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { AppController } from '../../../src/app.controller';
import { AppService } from '../../../src/app.service';
import {
    LIMITS, MAX_DOWNTIME_MIN, TOTAL_PINGS, Verdict,
    aiFailurePassed, analyseMonitorLog, buildIncidentLog, calcAvailability, calcMttr, collectCoreSpecs, collectE2eSpecs,
    countOpenCriticalDefects, emptyCoreRun, formatReport, isAvailabilityOk, isMttrOk, mergeCoreRuns, parseMonitorLog,
    runCoreWorkflowTests, summarizeByWorkflow, uncoveredWorkflows, CoreRun, Incident,
} from './helpers/reliability-metrics';

/**
 * NFR-2 · RELIABILITY (non-functional)  — cam kết Review 2
 *   Threshold : Availability >= 98%/month in staging, MTTR < 1 hour, zero open critical defects (+ AI-failure handling)
 *   Method    : Uptime monitor pings the health check every minute; MTTR lấy từ incident log;
 *               critical defects đếm từ core-workflow test runs.
 *
 * Cách đo (chạy: `npm run test:nfr:reliability`):
 *  1) Availability + MTTR (MÔ PHỎNG, chạy được mọi lúc): dựng ĐÚNG AppController thật (GET /api/v1/health, không DB, không guard),
 *     "uptime monitor" ping 1 lần/phút trong 1 THÁNG mô phỏng (30 ngày x 1.440 phút = 43.200 ping HTTP thật, đồng hồ mô phỏng).
 *     Có 3 lần "sập thật" (app.close() -> ECONNREFUSED thật -> khởi động lại). Monitor ghi incident log; MTTR tính từ log đó.
 *  2) Open critical defects: chạy jest con trên các unit spec của 5 workflow; mỗi test fail / suite không chạy được = 1 lỗi.
 *     Log in bảng bao phủ theo WF-01..05; thiếu workflow nào thì KHÔNG được kết luận "0 lỗi".
 *  3) AI-failure handling: 10 kịch bản TC-OBJ03-01..10 phải đạt 10/10 (các kịch bản 11.. được liệt kê thêm).
 *  4) BẰNG CHỨNG STAGING THẬT (đúng chữ "in staging" của cam kết) — hai cách, đều tuỳ chọn:
 *       a. RELIABILITY_MONITOR_LOG = file JSONL do tools/reliability/uptime-monitor.js ghi (monitor chạy 1 ping/phút trên staging) -> TC-REL-08
 *       b. RELIABILITY_STAGING_URL = probe nhanh (spot-check), KHÔNG thay thế cho monitor cả tháng.
 *
 * Biến môi trường (tuỳ chọn):
 *   RELIABILITY_MONITOR_LOG         đường dẫn file JSONL của monitor thật (xem tools/reliability/uptime-monitor.js)
 *   RELIABILITY_STAGING_URL         URL health của staging -> thêm probe nhanh
 *   RELIABILITY_STAGING_PINGS       số ping probe staging (mặc định 30)
 *   RELIABILITY_STAGING_INTERVAL_MS khoảng cách ping probe (mặc định 1000)
 *   RELIABILITY_INCLUDE_E2E         =1 -> chạy thêm test/e2e/*.e2e-spec.ts (cần DATABASE_URL + Redis) và tính vào critical defects
 *   RELIABILITY_CORE_SPEC_DIRS      giới hạn thư mục con của test/ cho jest con, ví dụ "vitals,lab-test" (tắt kiểm tra bao phủ WF)
 *   RELIABILITY_JEST_CONFIG         file config jest cho jest con (mặc định: cấu hình jest trong package.json)
 *   RELIABILITY_TEST_TIMEOUT_MS     timeout mỗi test của jest con (mặc định 60000)
 */

const ROOT = path.resolve(__dirname, '..', '..', '..');
// KHÔNG để trong logs/non-functional/reliability/: log-reporter của repo ghi log jest của file này vào đúng thư mục đó và gộp MỌI *.json
// ở đó thành results.csv -> reliability.report.json (không có `cases`) sẽ làm reporter lỗi. Dùng logs/nfr/reliability/ (cùng kiểu logs/nfr/security/).
const LOG_DIR = path.join(ROOT, 'logs', 'nfr', 'reliability');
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
const INCLUDE_E2E = process.env.RELIABILITY_INCLUDE_E2E === '1';
const MONITOR_LOG = process.env.RELIABILITY_MONITOR_LOG;
const E2E_TIMEOUT_MS = Number(process.env.RELIABILITY_E2E_TIMEOUT_MS) || 180_000; // e2e chậm hơn unit (DB + Redis thật) -> không dùng timeout 60s của unit

/** Điều kiện tối thiểu để chạy e2e: có DATABASE_URL (shell hoặc .env) và có spec e2e. Trả về '' nếu đủ. */
function e2ePreflightProblem(): string {
    const envFile = path.join(ROOT, '.env');
    const inDotEnv = fs.existsSync(envFile) && /^\s*DATABASE_URL\s*=/m.test(fs.readFileSync(envFile, 'utf8'));
    if (!process.env.DATABASE_URL && !inDotEnv) {
        return 'E2E NOT RUN: DATABASE_URL không có trong môi trường hoặc .env (e2e cần PostgreSQL đã `prisma migrate` + `prisma db seed`, và Redis). Dùng DB e2e riêng, KHÔNG dùng DB production.';
    }
    if (collectE2eSpecs(ROOT).length === 0) return 'E2E NOT RUN: không tìm thấy test/e2e/*.e2e-spec.ts.';
    return '';
}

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
const gitCommit = () => { try { return spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() || 'n/a'; } catch { return 'n/a'; } };

// ------------------------------------------------------------------------------------------------ trạng thái dùng chung
const sim: { oks: boolean[]; latencies: number[]; incidents: Incident[]; restartMs: number[] } = { oks: [], latencies: [], incidents: [], restartMs: [] };
let core: CoreRun | undefined;
let staging: { oks: boolean[]; ms: number[] } | undefined;
let monitor: ReturnType<typeof analyseMonitorLog> | undefined;
let monitorError = '';
const verdicts: Record<string, Verdict> = {};
const startedAt = new Date();

/**
 * Bọc mỗi test case: đo thời gian + BẢO ĐẢM log khớp jest. Nếu một `expect` ném lỗi SAU khi verdict đã ghi PASS
 * (vd: downtime khác kế hoạch, probe staging lỗi...), verdict bị ghi đè thành FAIL kèm lý do — không để log "PASS giả".
 */
const measure = (id: string, fn: () => void) => () => {
    const t0 = performance.now();
    try {
        fn();
        if (verdicts[id]) verdicts[id].durationMs = performance.now() - t0;
    } catch (e: any) {
        const v = verdicts[id] ?? { name: id, pass: false, detail: '' };
        verdicts[id] = { ...v, pass: false, durationMs: performance.now() - t0, detail: `${v.detail} | ASSERTION FAILED: ${String(e?.message ?? e).replace(/\u001b\[[0-9;]*m/g, '').split('\n')[0].slice(0, 200)}` };
        throw e;
    } finally {
        if (verdicts[id]) verdicts[id].id = id;
    }
};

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
        // incident log: gắn nhãn sự cố + thời gian khởi động lại thật vào từng bản ghi
        sim.incidents = buildIncidentLog(sim.oks, SIM_START).map((inc, i) => ({
            ...inc,
            cause: DRILLS[i] ? `planned crash drill "${DRILLS[i].label}" (app.close() -> ECONNREFUSED)` : 'unexpected outage (not a planned drill)',
            restartMs: sim.restartMs[i],
        }));
    }, 300_000);

    // ---- Bước 2: core-workflow test runs (jest con) -> critical defects + AI-failure scenarios
    beforeAll(() => {
        const runs = [runCoreWorkflowTests(ROOT, collectCoreSpecs(ROOT, CORE_DIRS), JEST_CONFIG)];
        if (INCLUDE_E2E) {
            // Chưa đủ điều kiện chạy e2e thì báo RÕ "NOT RUN" (core.executed=false -> TC-REL-03 FAIL, không bao giờ "0 lỗi" giả),
            // thay vì để từng suite e2e sập vì thiếu DATABASE_URL rồi bị đếm nhầm là lỗi sản phẩm.
            const problem = e2ePreflightProblem();
            runs.push(problem
                ? { ...emptyCoreRun(), note: problem }
                : runCoreWorkflowTests(ROOT, collectE2eSpecs(ROOT), 'test/jest-e2e.json', E2E_TIMEOUT_MS));
        }
        core = mergeCoreRuns(runs);
    }, 1_800_000);

    // ---- Bước 3 (tuỳ chọn): probe staging nhanh
    beforeAll(async () => {
        if (!STAGING_URL) return;
        const oks: boolean[] = [];
        const ms: number[] = [];
        for (let i = 0; i < STAGING_PINGS; i++) {
            const t0 = performance.now();
            try { const res = await fetch(STAGING_URL, { signal: AbortSignal.timeout(5000) }); oks.push(res.ok); } catch { oks.push(false); }
            ms.push(performance.now() - t0);
            if (i < STAGING_PINGS - 1) await new Promise((r) => setTimeout(r, STAGING_INTERVAL_MS));
        }
        staging = { oks, ms };
    }, 600_000);

    // ---- Bước 4 (tuỳ chọn): log của monitor THẬT chạy trên staging
    beforeAll(() => {
        if (!MONITOR_LOG) return;
        try { monitor = analyseMonitorLog(parseMonitorLog(fs.readFileSync(path.resolve(ROOT, MONITOR_LOG), 'utf8'))); }
        catch (e: any) { monitorError = String(e?.message ?? e); }
    });

    afterAll(() => {
        const a = calcAvailability(sim.oks);
        const m = calcMttr(sim.incidents);
        const coreFiles = core?.suites ?? 0;
        const condition =
            `Availability: ${LIMITS.monthDays} days x 24 h x 60 min = ${TOTAL_PINGS.toLocaleString('en-US')} pings (1 ping/min) on GET /api/v1/health, ` +
            `${DRILLS.length} crash drills (${DRILLS.map((d) => d.durationMin).join(', ')} min = ${DRILL_DOWN_MIN} min planned downtime); ` +
            `MTTR: all incidents in the monitor's incident log (${DRILLS.length} expected); ` +
            `Critical defects: every failing test or non-running suite in ${coreFiles} core-workflow suites (${core?.tests ?? 0} tests${INCLUDE_E2E ? ', unit + e2e' : ', unit only'}); ` +
            `AI-failure handling: ${LIMITS.aiFailureScenarios} mandatory scenarios TC-OBJ03-01..10`;

        const stagingLines: string[] = [];
        if (staging) {
            const s = calcAvailability(staging.oks);
            stagingLines.push(`Quick probe ${STAGING_URL}: ${s.okCount}/${s.total} OK = ${s.pct.toFixed(2)}% (${STAGING_PINGS} pings every ${STAGING_INTERVAL_MS} ms, p95=${percentile(staging.ms, 95).toFixed(0)} ms) -> ${isAvailabilityOk(s.pct) ? 'PASS' : 'FAIL'} [spot-check only, NOT a monthly figure]`);
        } else {
            stagingLines.push('Quick probe: NOT RUN (set RELIABILITY_STAGING_URL to probe the real staging health endpoint)');
        }
        if (monitor) {
            stagingLines.push(
                `Real monitor log ${MONITOR_LOG}: ${monitor.okCount}/${monitor.total} pings OK = ${monitor.pct.toFixed(4)}%, ${monitor.firstAt} -> ${monitor.lastAt} (${monitor.spanDays.toFixed(2)} days)`,
                `  monitor coverage: expected ${monitor.expectedPings} pings, missing ${monitor.missingPings} (monitor not running; not counted as app downtime), incidents=${monitor.incidents.length}`,
                ...monitor.incidents.map((i) => `  #${i.id} detected=${i.detectedAt} resolved=${i.resolvedAt ?? 'NOT RESOLVED'} duration=${i.durationMin.toFixed(1)} min cause="${i.cause}"`),
            );
        } else {
            stagingLines.push(monitorError ? `Real monitor log: UNREADABLE (${monitorError})` : 'Real monitor log: NOT PROVIDED (run tools/reliability/uptime-monitor.js against staging, then set RELIABILITY_MONITOR_LOG)');
        }

        const limitations: string[] = [
            'TC-REL-01/02 run on an in-process copy of the real health controller with a SIMULATED month clock (43,200 real HTTP pings, 3 real crashes); they prove the measurement logic, not the uptime of the deployed staging server.',
            'The health endpoint does not query Postgres/Redis/MinIO, so "up" means the Node process answers, not that every dependency is healthy.',
            monitor ? `Real staging evidence covers ${monitor.spanDays.toFixed(1)} day(s)${monitor.spanDays < LIMITS.monthDays ? ` (< ${LIMITS.monthDays} days: not yet a full month)` : ''}.` : 'No real staging monitor log was supplied, so the "in staging" part of the threshold is NOT evidenced by this run.',
            INCLUDE_E2E ? 'E2E suites were included in the core-workflow run.' : 'E2E suites (need DB + Redis) were excluded; set RELIABILITY_INCLUDE_E2E=1 to count their failures too.',
            'Every failing test is counted as a "critical defect" (no severity triage); skipped tests are listed but not counted.',
        ];
        const environment = [
            `Node ${process.version}, ${os.type()} ${os.release()} (${os.arch()}), ${os.cpus().length} CPU`,
            `Git commit: ${gitCommit()}`,
            `Config: RELIABILITY_STAGING_URL=${STAGING_URL ?? '(unset)'}, RELIABILITY_MONITOR_LOG=${MONITOR_LOG ?? '(unset)'}, RELIABILITY_INCLUDE_E2E=${INCLUDE_E2E ? '1' : '0'}, RELIABILITY_CORE_SPEC_DIRS=${CORE_DIRS.join(',') || '(all)'}`,
        ];
        const mode = [
            'Availability / MTTR (TC-REL-01, 02): SIMULATED month clock, REAL HTTP pings + REAL crash/restart of the health app',
            'Critical defects / AI-failure (TC-REL-03, 04): REAL jest run of the repository test suites',
            `Staging (TC-REL-08): ${monitor ? 'REAL monitor log supplied' : 'not supplied'}`,
        ];
        const extra: string[] = [
            `Health ping latency: p50=${percentile(sim.latencies, 50).toFixed(2)} ms, p95=${percentile(sim.latencies, 95).toFixed(2)} ms, max=${sim.latencies.reduce((x, y) => Math.max(x, y), 0).toFixed(2)} ms`,
            `Real restart time after crash (ms): ${sim.restartMs.map((x) => x.toFixed(0)).join(', ') || 'n/a'}`,
            `Self-check (negative controls): ${['TC-REL-05', 'TC-REL-06', 'TC-REL-07'].map((id) => `${id}=${verdicts[id]?.pass === true ? 'PASS' : 'FAIL'}`).join(', ')}`,
        ];

        const ids = ['TC-REL-01', 'TC-REL-02', 'TC-REL-03', 'TC-REL-04', 'TC-REL-05', 'TC-REL-06', 'TC-REL-07', 'TC-REL-08'];
        const all: Verdict[] = ids.map((id) => verdicts[id] ?? { id, name: id, pass: null, detail: 'not executed' });
        const report = formatReport({ startedAt, finishedAt: new Date(), condition, environment, mode, verdicts: all, incidents: sim.incidents, core, stagingLines, limitations, extra });
        fs.mkdirSync(LOG_DIR, { recursive: true });
        fs.writeFileSync(path.join(LOG_DIR, 'reliability.report.log'), report + '\n', 'utf8');
        fs.writeFileSync(path.join(LOG_DIR, 'reliability.report.json'), JSON.stringify({
            startedAt, finishedAt: new Date(), environment, availability: a, mttr: m, incidents: sim.incidents, drills: DRILLS,
            core, coverage: core ? summarizeByWorkflow(core) : null, verdicts: all, staging: staging ?? null, monitor: monitor ?? null, limitations,
        }, null, 2), 'utf8');
        process.stdout.write(`\n${report}\n`);
    });

    // ---------------------------------------------------------------------------------------------------- 4 chỉ số cam kết
    it('TC-REL-01 [Availability]: >= 98%/tháng (<= 864/43.200 phút downtime) với ping 1 lần/phút', measure('TC-REL-01', () => {
        const a = calcAvailability(sim.oks);
        const pass = a.total === TOTAL_PINGS && isAvailabilityOk(a.pct) && a.downMin <= MAX_DOWNTIME_MIN && a.downMin === DRILL_DOWN_MIN
            && (!staging || isAvailabilityOk(calcAvailability(staging.oks).pct));
        verdicts['TC-REL-01'] = { name: 'Availability', pass, detail: `${a.pct.toFixed(4)}% (${a.okCount}/${a.total} pings OK, downtime ${a.downMin} min of max ${MAX_DOWNTIME_MIN}, threshold >= ${LIMITS.availabilityMinPct}%) [simulated month]` };
        expect(a.total).toBe(TOTAL_PINGS);
        expect(a.pct).toBeGreaterThanOrEqual(LIMITS.availabilityMinPct);
        expect(a.downMin).toBe(DRILL_DOWN_MIN); // downtime đúng bằng các lần sập có kế hoạch: ngoài ra không có ping lỗi nào
        if (staging) expect(isAvailabilityOk(calcAvailability(staging.oks).pct)).toBe(true);
    }));

    it('TC-REL-02 [MTTR]: monitor phát hiện đủ sự cố trong incident log và MTTR < 1 giờ', measure('TC-REL-02', () => {
        const m = calcMttr(sim.incidents);
        const durationsOk = JSON.stringify(sim.incidents.map((i) => i.durationMin)) === JSON.stringify(DRILLS.map((d) => d.durationMin));
        const restartOk = sim.restartMs.length === DRILLS.length && sim.restartMs.every((ms) => ms < LIMITS.mttrMaxMin * 60_000);
        const pass = isMttrOk(m) && m.incidents === DRILLS.length && durationsOk && restartOk;
        verdicts['TC-REL-02'] = { name: 'MTTR', pass, detail: `${m.mttrMin?.toFixed(2)} min over ${m.incidents} incident(s), max ${m.maxMin?.toFixed(0)} min, unresolved ${m.unresolved} (threshold < ${LIMITS.mttrMaxMin} min); real restart ${sim.restartMs.map((x) => x.toFixed(0)).join('/')} ms` };
        expect(m.incidents).toBe(DRILLS.length);
        expect(m.unresolved).toBe(0);
        expect(m.mttrMin!).toBeLessThan(LIMITS.mttrMaxMin);
        expect(sim.incidents.map((i) => i.durationMin)).toEqual(DRILLS.map((d) => d.durationMin));
        sim.restartMs.forEach((ms) => expect(ms).toBeLessThan(LIMITS.mttrMaxMin * 60_000)); // thời gian khởi động lại thật cũng phải < 1 giờ
    }));

    it('TC-REL-03 [Open critical defects]: 0 lỗi nghiêm trọng từ core-workflow test runs (bao phủ đủ WF-01..05)', measure('TC-REL-03', () => {
        const n = core ? countOpenCriticalDefects(core) : Number.POSITIVE_INFINITY;
        // Khi chạy đủ thư mục (không giới hạn RELIABILITY_CORE_SPEC_DIRS) mọi workflow cam kết phải có test được chạy, nếu không "0 lỗi" là kết luận rỗng.
        const uncovered = core && !CORE_DIRS.length ? uncoveredWorkflows(core) : [];
        const pass = n === LIMITS.maxOpenCriticalDefects && (core?.tests ?? 0) > 0 && uncovered.length === 0;
        verdicts['TC-REL-03'] = { name: 'Open critical defects', pass, detail: `${Number.isFinite(n) ? n : 'unknown (core run not executed)'} (threshold = ${LIMITS.maxOpenCriticalDefects}; ${core?.tests ?? 0} tests, ${core?.suites ?? 0} suites, ${core?.skipped ?? 0} skipped; workflows without tests: ${uncovered.join(',') || 'none'})` };
        expect(core?.executed).toBe(true);
        expect(core!.defects).toEqual([]);
        expect(n).toBe(LIMITS.maxOpenCriticalDefects);
        expect(core!.tests).toBeGreaterThan(0);
        expect(uncovered).toEqual([]);
    }));

    it('TC-REL-04 [AI-failure handling]: 10/10 kịch bản lỗi AI không làm dừng luồng ngoại trú', measure('TC-REL-04', () => {
        const passed = core ? aiFailurePassed(core) : 0;
        const pass = passed === LIMITS.aiFailureScenarios && core?.aiScenarios.length === LIMITS.aiFailureScenarios;
        verdicts['TC-REL-04'] = { name: 'AI-failure handling', pass, detail: `${passed}/${LIMITS.aiFailureScenarios} scenarios passed (TC-OBJ03-01..10); supplementary ${core?.aiExtra.filter((s) => s.status === 'passed').length ?? 0}/${core?.aiExtra.length ?? 0}` };
        expect(core?.aiScenarios).toHaveLength(LIMITS.aiFailureScenarios);
        expect(passed).toBe(LIMITS.aiFailureScenarios);
    }));

    // ---------------------------------------------------------------------------------------------------- negative controls
    // Chứng minh bộ đo KHÔNG "pass giả": với dữ liệu xấu, chính các hàm tính toán phải báo vi phạm.
    it('TC-REL-05 [self-check]: sập 900 phút/tháng => availability 97,92% bị đánh trượt', measure('TC-REL-05', () => {
        const oks = Array.from({ length: TOTAL_PINGS }, (_, i) => !(i >= 1000 && i < 1900));
        const a = calcAvailability(oks);
        const pass = !isAvailabilityOk(a.pct) && a.downMin > MAX_DOWNTIME_MIN;
        verdicts['TC-REL-05'] = { name: 'negative control availability', pass, detail: `${a.pct.toFixed(2)}% must be rejected` };
        expect(a.pct).toBeCloseTo(97.9167, 3);
        expect(isAvailabilityOk(a.pct)).toBe(false);
    }));

    it('TC-REL-06 [self-check]: sự cố 90 phút hoặc chưa khắc phục => MTTR bị đánh trượt', measure('TC-REL-06', () => {
        const slow = buildIncidentLog(Array.from({ length: 200 }, (_, i) => !(i >= 10 && i < 100)), SIM_START);
        const open = buildIncidentLog(Array.from({ length: 200 }, (_, i) => i < 150), SIM_START);
        const pass = !isMttrOk(calcMttr(slow)) && !isMttrOk(calcMttr(open));
        verdicts['TC-REL-06'] = { name: 'negative control MTTR', pass, detail: `slow MTTR=${calcMttr(slow).mttrMin} min, unresolved=${calcMttr(open).unresolved} must be rejected` };
        expect(calcMttr(slow).mttrMin).toBe(90);
        expect(isMttrOk(calcMttr(slow))).toBe(false);
        expect(isMttrOk(calcMttr(open))).toBe(false);
    }));

    it('TC-REL-07 [self-check]: core run không chạy được / có test fail / thiếu workflow => KHÔNG được tính là "0 lỗi"', measure('TC-REL-07', () => {
        const base: CoreRun = { ...emptyCoreRun(), executed: true, exitCode: 1, suites: 1, tests: 1, failed: 1, defects: [{ file: 'x', test: 'y', message: 'z' }] };
        const notRun = { ...base, executed: false, defects: [] };
        const noWf = { ...emptyCoreRun(), executed: true, exitCode: 0, suites: 1, tests: 1, passed: 1, suiteStats: [{ file: 'test/vitals/a.spec.ts', tests: 1, passed: 1, failed: 0, skipped: 0, durationMs: 1, workflows: ['WF-01'] }] };
        const pass = countOpenCriticalDefects(base) === 1 && countOpenCriticalDefects(notRun) === Number.POSITIVE_INFINITY && uncoveredWorkflows(noWf).join() === 'WF-02,WF-03,WF-04,WF-05';
        verdicts['TC-REL-07'] = { name: 'negative control critical defects', pass, detail: 'failing run => 1, not-executed run => unknown (never 0), run covering only WF-01 => WF-02..05 reported uncovered' };
        expect(countOpenCriticalDefects(base)).toBe(1);
        expect(countOpenCriticalDefects(notRun)).toBe(Number.POSITIVE_INFINITY);
        expect(uncoveredWorkflows(noWf)).toEqual(['WF-02', 'WF-03', 'WF-04', 'WF-05']);
    }));

    // ---------------------------------------------------------------------------------------------------- bằng chứng staging thật (tuỳ chọn)
    it('TC-REL-08 [Real staging monitor]: log monitor thật (1 ping/phút) đạt Availability >= 98%, MTTR < 1h, không sự cố treo', measure('TC-REL-08', () => {
        if (!MONITOR_LOG || monitorError || !monitor) {
            verdicts['TC-REL-08'] = { name: 'Real staging monitor', pass: null, detail: monitorError ? `log unreadable: ${monitorError}` : 'NOT PROVIDED - set RELIABILITY_MONITOR_LOG to a JSONL from tools/reliability/uptime-monitor.js' };
            return;
        }
        const mt = calcMttr(monitor.incidents);
        const okThresholds = monitor.total > 0 && isAvailabilityOk(monitor.pct) && isMttrOk(mt);
        const fullMonth = monitor.spanDays >= LIMITS.monthDays - 1;
        // Đạt ngưỡng nhưng chưa đủ 30 ngày => chỉ "SKIP" (chưa đủ bằng chứng), không tự nhận PASS cho cả tháng; vi phạm ngưỡng => FAIL.
        const pass = !okThresholds ? false : fullMonth ? true : null;
        verdicts['TC-REL-08'] = { name: 'Real staging monitor', pass, detail: `${monitor.pct.toFixed(4)}% over ${monitor.spanDays.toFixed(2)} days (${monitor.okCount}/${monitor.total} OK), ${mt.incidents} incident(s), MTTR=${mt.mttrMin?.toFixed(1) ?? 'n/a'} min, unresolved ${mt.unresolved}${fullMonth ? '' : ' - INCOMPLETE: less than a full month of data'}` };
        expect(monitor.total).toBeGreaterThan(0);
        expect(monitor.pct).toBeGreaterThanOrEqual(LIMITS.availabilityMinPct);
        expect(mt.unresolved).toBe(0);
        if (mt.mttrMin !== null) expect(mt.mttrMin).toBeLessThan(LIMITS.mttrMaxMin);
    }));
});
