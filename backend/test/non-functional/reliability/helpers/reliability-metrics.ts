import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Cam kết NFR-2 (Reliability) — chép NGUYÊN VĂN từ SEP490_FA26SE296_R2_Commitment, mục 4.
 * Bảng cam kết chỉ có các cột: ID | Quality attribute | Metric | Threshold | Measurement method | Owner.
 * (Cột "Condition" không có trong bảng cam kết -> được định lượng hoá bên dưới từ các hằng số của bài test.)
 */
export const NFR2 = {
    id: 'NFR-2',
    characteristic: 'Reliability',
    metric: 'MTTR, number of open critical defects, and AI-failure handling',
    thresholdVerbatim: 'Availability ≥ 98%/month in staging, MTTR < 1 hour, zero open critical defects.',
    method:
        'Uptime monitor pings the health check every minute, and MTTR is taken from the incident log. ' +
        'Critical defects are counted from core-workflow test runs.',
    owner: 'Khưu Trọng Quân, Nguyễn Bá Anh Nguyên',
} as const;

/** Ngưỡng định lượng của NFR-2. */
export const LIMITS = {
    availabilityMinPct: 98, // Availability 98%/month in staging
    monthDays: 30,
    pingIntervalMin: 1, // ping mỗi phút
    mttrMaxMin: 60, // MTTR < 1 hour
    maxOpenCriticalDefects: 0, // zero open critical defects
    aiFailureScenarios: 10, // OBJ-03: 10 kịch bản lỗi AI bắt buộc (TC-OBJ03-01..10)
} as const;

export const TOTAL_PINGS = LIMITS.monthDays * 24 * 60 / LIMITS.pingIntervalMin; // 43.200
export const MAX_DOWNTIME_MIN = Math.floor((TOTAL_PINGS * (100 - LIMITS.availabilityMinPct)) / 100); // 864

/** File chứa kịch bản AI-failure (OBJ-03) — dùng cho chỉ số "AI-failure handling". */
export const AI_FAILURE_SPEC = 'test/wf03-lab-testing/objectives/obj03-ai-failure-handling.spec.ts';
const AI_MANDATORY_RE = /^TC-OBJ03-(0[1-9]|10)\b/; // 10 kịch bản bắt buộc
const AI_ANY_RE = /^TC-OBJ03-\d+\b/; // gồm cả các kịch bản bổ sung (11..)

// ------------------------------------------------------------------------------------------------ Availability / MTTR
export interface Incident {
    id: number;
    detectedAt: string; // ping lỗi đầu tiên
    resolvedAt: string | null; // ping thành công đầu tiên sau đó
    durationMin: number;
    resolved: boolean;
    cause?: string; // nguyên nhân / nhãn sự cố (drill hoặc HTTP status của monitor thật)
    restartMs?: number; // thời gian khởi động lại THẬT (ms) nếu đo được
}

export const calcAvailability = (oks: boolean[]) => {
    const total = oks.length;
    const okCount = oks.filter(Boolean).length;
    const downMin = (total - okCount) * LIMITS.pingIntervalMin;
    return { total, okCount, failed: total - okCount, downMin, pct: total === 0 ? 0 : (okCount / total) * 100 };
};

/** Dựng "incident log" từ chuỗi ping: một sự cố = chuỗi ping lỗi liên tiếp, kết thúc ở ping thành công đầu tiên. */
export const buildIncidentLog = (oks: boolean[], startedAt: Date): Incident[] => {
    const at = (i: number) => new Date(startedAt.getTime() + i * LIMITS.pingIntervalMin * 60_000).toISOString();
    const log: Incident[] = [];
    let open: number | null = null;
    oks.forEach((ok, i) => {
        if (!ok && open === null) open = i;
        if (ok && open !== null) {
            log.push({ id: log.length + 1, detectedAt: at(open), resolvedAt: at(i), durationMin: (i - open) * LIMITS.pingIntervalMin, resolved: true });
            open = null;
        }
    });
    if (open !== null) {
        log.push({ id: log.length + 1, detectedAt: at(open), resolvedAt: null, durationMin: (oks.length - open) * LIMITS.pingIntervalMin, resolved: false });
    }
    return log;
};

/** MTTR = trung bình (resolvedAt - detectedAt) của các sự cố trong incident log. Sự cố chưa khắc phục => vi phạm. */
export const calcMttr = (log: Incident[]) => {
    const resolved = log.filter((i) => i.resolved);
    const durations = resolved.map((i) => (Date.parse(i.resolvedAt!) - Date.parse(i.detectedAt)) / 60_000);
    return {
        incidents: log.length,
        unresolved: log.length - resolved.length,
        mttrMin: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null,
        maxMin: durations.length ? Math.max(...durations) : null,
    };
};

export const isAvailabilityOk = (pct: number) => pct >= LIMITS.availabilityMinPct;
export const isMttrOk = (m: ReturnType<typeof calcMttr>) => m.unresolved === 0 && (m.mttrMin === null || m.mttrMin < LIMITS.mttrMaxMin);

// ------------------------------------------------------------------------------------------------ Monitor THẬT (staging)
/** Một dòng JSONL do tools/reliability/uptime-monitor.js ghi: {"t":"ISO","ok":true,"status":200,"ms":12} */
export interface MonitorEntry { t: string; ok: boolean; status?: number; ms?: number; error?: string }

export const parseMonitorLog = (text: string): MonitorEntry[] =>
    text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .flatMap((l) => {
            try {
                const e = JSON.parse(l);
                return typeof e.t === 'string' && !Number.isNaN(Date.parse(e.t)) && typeof e.ok === 'boolean' ? [e as MonitorEntry] : [];
            } catch { return []; }
        })
        .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));

export interface MonitorAnalysis {
    total: number; okCount: number; pct: number;
    firstAt: string | null; lastAt: string | null; spanDays: number;
    expectedPings: number; missingPings: number; // ping thiếu = chính monitor không chạy (không tính là downtime của app)
    incidents: Incident[];
}

export const analyseMonitorLog = (entries: MonitorEntry[]): MonitorAnalysis => {
    const total = entries.length;
    const okCount = entries.filter((e) => e.ok).length;
    const first = total ? Date.parse(entries[0].t) : NaN;
    const last = total ? Date.parse(entries[total - 1].t) : NaN;
    const spanMin = total ? (last - first) / 60_000 : 0;
    const incidents: Incident[] = [];
    let open: MonitorEntry | null = null;
    for (const e of entries) {
        if (!e.ok && !open) open = e;
        if (e.ok && open) {
            incidents.push({ id: incidents.length + 1, detectedAt: open.t, resolvedAt: e.t, durationMin: (Date.parse(e.t) - Date.parse(open.t)) / 60_000, resolved: true, cause: open.error || (open.status ? `HTTP ${open.status}` : 'no response') });
            open = null;
        }
    }
    if (open) {
        incidents.push({ id: incidents.length + 1, detectedAt: open.t, resolvedAt: null, durationMin: (last - Date.parse(open.t)) / 60_000 + LIMITS.pingIntervalMin, resolved: false, cause: open.error || (open.status ? `HTTP ${open.status}` : 'no response') });
    }
    const expectedPings = total ? Math.round(spanMin / LIMITS.pingIntervalMin) + 1 : 0;
    return {
        total, okCount, pct: total ? (okCount / total) * 100 : 0,
        firstAt: total ? entries[0].t : null, lastAt: total ? entries[total - 1].t : null,
        spanDays: spanMin / 1440, expectedPings, missingPings: Math.max(0, expectedPings - total), incidents,
    };
};

// ------------------------------------------------------------------------------------------------ Critical defects / AI failure
export interface Defect { file: string; test: string; message: string }
export interface SuiteStat { file: string; tests: number; passed: number; failed: number; skipped: number; durationMs: number; workflows: string[] }
export interface AiScenario { title: string; status: string; durationMs: number }
export interface CoreRun {
    executed: boolean; // false: jest con không sinh được kết quả -> KHÔNG thể khẳng định "0 lỗi"
    exitCode: number | null;
    suites: number;
    tests: number;
    passed: number;
    failed: number;
    skipped: number; // test bị skip/todo: không tính lỗi nhưng PHẢI hiện trong log (tránh che lỗi)
    suiteErrors: number; // suite không chạy nổi (lỗi compile/import) — tính là lỗi nghiêm trọng
    durationMs: number;
    defects: Defect[];
    suiteStats: SuiteStat[];
    aiScenarios: AiScenario[]; // 10 kịch bản BẮT BUỘC (TC-OBJ03-01..10)
    aiExtra: AiScenario[]; // kịch bản bổ sung (TC-OBJ03-11..)
    note: string;
}

export const emptyCoreRun = (): CoreRun => ({
    executed: false, exitCode: null, suites: 0, tests: 0, passed: 0, failed: 0, skipped: 0, suiteErrors: 0,
    durationMs: 0, defects: [], suiteStats: [], aiScenarios: [], aiExtra: [], note: '',
});

/** Gom các lần chạy (unit + e2e) thành một. executed chỉ true khi TẤT CẢ lần chạy đều sinh được kết quả. */
export const mergeCoreRuns = (runs: CoreRun[]): CoreRun =>
    runs.reduce((a, r) => ({
        executed: a.executed && r.executed,
        exitCode: a.exitCode === 0 ? r.exitCode : a.exitCode,
        suites: a.suites + r.suites, tests: a.tests + r.tests, passed: a.passed + r.passed, failed: a.failed + r.failed,
        skipped: a.skipped + r.skipped, suiteErrors: a.suiteErrors + r.suiteErrors, durationMs: a.durationMs + r.durationMs,
        defects: [...a.defects, ...r.defects], suiteStats: [...a.suiteStats, ...r.suiteStats],
        aiScenarios: [...a.aiScenarios, ...r.aiScenarios], aiExtra: [...a.aiExtra, ...r.aiExtra],
        note: [a.note, r.note].filter(Boolean).join(' | '),
    }), { ...emptyCoreRun(), executed: true, exitCode: 0 });

// ---- ánh xạ spec -> workflow cam kết (WF-01..05) để chứng minh "core-workflow test runs" bao phủ đủ 5 workflow
export const WORKFLOWS = ['WF-01', 'WF-02', 'WF-03', 'WF-04', 'WF-05'] as const;
const WF_BY_DIR: Record<string, string[]> = {
    'appointment-registration': ['WF-01'], 'reception-intake': ['WF-01'], vitals: ['WF-01'], 'doctor-schedule': ['WF-01'], common: ['WF-01'],
    payment: ['WF-01', 'WF-02'],
    'pre-doctor-examination': ['WF-02'],
    'wf03-lab-testing': ['WF-03'],
    'post-test-consultation': ['WF-04'], pharmacy: ['WF-04'],
    auth: ['WF-05'], patient: ['WF-05'],
    platform: ['F-15'],
};
export const workflowsOf = (relFile: string): string[] => {
    const p = relFile.split(path.sep).join('/');
    const e2e = /test\/e2e\/(wf0([1-5]))-/.exec(p);
    if (e2e) return [`WF-0${e2e[2]}`];
    if (/test\/e2e\/(appointment-registration|vitals)\./.test(p)) return ['WF-01'];
    const dir = /^test\/([^/]+)\//.exec(p)?.[1] ?? '';
    return WF_BY_DIR[dir] ?? [];
};

export const summarizeByWorkflow = (run: CoreRun) =>
    [...WORKFLOWS, 'F-15'].map((wf) => {
        const s = run.suiteStats.filter((x) => x.workflows.includes(wf));
        return {
            wf, suites: s.length,
            tests: s.reduce((a, x) => a + x.tests, 0), passed: s.reduce((a, x) => a + x.passed, 0),
            failed: s.reduce((a, x) => a + x.failed, 0), skipped: s.reduce((a, x) => a + x.skipped, 0),
            defects: run.defects.filter((d) => workflowsOf(d.file).includes(wf)).length,
        };
    });
/** Workflow cam kết chưa có test nào được chạy => "0 lỗi" sẽ là kết luận rỗng. */
export const uncoveredWorkflows = (run: CoreRun) => summarizeByWorkflow(run).filter((w) => WORKFLOWS.includes(w.wf as any) && w.tests === 0).map((w) => w.wf);

const SKIP_DIRS = new Set(['e2e', 'non-functional', 'smoke', 'reporters', 'helpers', 'node_modules']);

/** "Core-workflow test runs" = mọi unit spec dưới test/ (trừ *.integration.spec.ts cần DB, e2e, smoke, và chính bài test NFR này). */
export const collectCoreSpecs = (root: string, onlyDirs?: string[]): string[] => {
    const testRoot = path.join(root, 'test');
    const walk = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : walk(p);
            return /\.spec\.ts$/.test(e.name) && !/\.integration\.spec\.ts$/.test(e.name) ? [p] : [];
        });
    const dirs = onlyDirs?.length ? onlyDirs.map((d) => path.join(testRoot, d)) : [testRoot];
    const files = new Set(dirs.flatMap((d) => (fs.existsSync(d) ? walk(d) : [])));
    files.add(path.join(root, AI_FAILURE_SPEC)); // luôn có file AI-failure để đo chỉ số thứ 4
    return [...files].filter((f) => fs.existsSync(f)).sort();
};

/** Các spec e2e của 5 workflow (cần DB + Redis, chỉ chạy khi RELIABILITY_INCLUDE_E2E=1). */
export const collectE2eSpecs = (root: string): string[] => {
    const dir = path.join(root, 'test', 'e2e');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.e2e-spec\.ts$/.test(f)).map((f) => path.join(dir, f)).sort() : [];
};

/** Chạy jest con (--runInBand, reporter mặc định để không ghi đè logs/) rồi gom kết quả JSON. */
export const runCoreWorkflowTests = (root: string, files: string[], jestConfig?: string, timeoutOverrideMs?: number): CoreRun => {
    const empty = emptyCoreRun();
    const jestBin = path.join(path.dirname(require.resolve('jest/package.json')), 'bin', 'jest.js');
    const outFile = path.join(os.tmpdir(), `reliability-core-${process.pid}-${Date.now()}.json`);
    // --testTimeout: vài spec (vd TC-OBJ02-07: 6 recording x 1,5s ≈ 9s) chạy tuần tự lâu hơn timeout mặc định 5s của jest -> nâng lên để
    // timeout của khung test không bị tính nhầm là "lỗi nghiêm trọng" của sản phẩm.
    const timeoutMs = timeoutOverrideMs ?? (Number(process.env.RELIABILITY_TEST_TIMEOUT_MS) || 60_000);
    const args = [jestBin, '--runTestsByPath', ...files, '--runInBand', '--ci', '--silent', '--reporters=default', `--testTimeout=${timeoutMs}`, '--json', `--outputFile=${outFile}`];
    if (jestConfig) args.push('--config', jestConfig);

    const t0 = Date.now();
    const proc = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test', RELIABILITY_NESTED: '1' }, maxBuffer: 64 * 1024 * 1024 });
    if (!fs.existsSync(outFile)) {
        return { ...empty, exitCode: proc.status, durationMs: Date.now() - t0, note: `jest con không sinh kết quả: ${(proc.stderr || proc.error?.message || '').slice(-400)}` };
    }
    const json = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    fs.rmSync(outFile, { force: true });

    const run: CoreRun = {
        ...empty, executed: true, exitCode: proc.status, suites: json.numTotalTestSuites, tests: json.numTotalTests,
        passed: json.numPassedTests, failed: json.numFailedTests, skipped: (json.numPendingTests || 0) + (json.numTodoTests || 0),
        durationMs: Date.now() - t0,
    };
    const strip = (s: string) => String(s || '').replace(/\u001b\[[0-9;]*m/g, '').trim();
    for (const suite of json.testResults as any[]) {
        const rel = path.relative(root, suite.name).split(path.sep).join('/');
        const asserts = suite.assertionResults as any[];
        run.suiteStats.push({
            file: rel, tests: asserts.length,
            passed: asserts.filter((a) => a.status === 'passed').length,
            failed: asserts.filter((a) => a.status === 'failed').length,
            skipped: asserts.filter((a) => a.status !== 'passed' && a.status !== 'failed').length,
            durationMs: Math.max(0, (suite.endTime || 0) - (suite.startTime || 0)),
            workflows: workflowsOf(rel),
        });
        if (suite.status === 'failed' && asserts.length === 0) {
            run.suiteErrors++;
            run.defects.push({ file: rel, test: '(suite không chạy được)', message: strip(suite.message).slice(0, 300) });
        }
        for (const a of asserts) {
            if (a.status === 'failed') run.defects.push({ file: rel, test: a.fullName, message: strip((a.failureMessages || []).join(' ')).slice(0, 300) });
            if (rel === AI_FAILURE_SPEC && AI_ANY_RE.test(a.title)) {
                (AI_MANDATORY_RE.test(a.title) ? run.aiScenarios : run.aiExtra).push({ title: a.title, status: a.status, durationMs: a.duration ?? 0 });
            }
        }
    }
    return run;
};

export const countOpenCriticalDefects = (run: CoreRun) => (run.executed ? run.defects.length : Number.POSITIVE_INFINITY);
export const aiFailurePassed = (run: CoreRun) => run.aiScenarios.filter((s) => s.status === 'passed').length;

// ------------------------------------------------------------------------------------------------ Log
export interface Verdict { name: string; pass: boolean | null; detail: string; id?: string; durationMs?: number }
export interface ReportInput {
    startedAt: Date;
    finishedAt: Date;
    condition: string;
    environment: string[];
    mode: string[]; // công khai cái gì mô phỏng / cái gì đo thật
    verdicts: Verdict[]; // TC-REL-01..08
    incidents: Incident[];
    core?: CoreRun;
    stagingLines: string[]; // probe staging nhanh + monitor thật
    limitations: string[];
    extra: string[];
}

const fmt = (n: number) => n.toLocaleString('en-US');
export const thresholdText = () =>
    `Availability >= ${LIMITS.availabilityMinPct}%/month in staging (downtime <= ${MAX_DOWNTIME_MIN} of ${fmt(TOTAL_PINGS)} min); ` +
    `MTTR < ${LIMITS.mttrMaxMin} min (1 hour); open critical defects = ${LIMITS.maxOpenCriticalDefects}; ` +
    `AI-failure handling = ${LIMITS.aiFailureScenarios}/${LIMITS.aiFailureScenarios} failure scenarios keep the outpatient flow running`;

const tag = (p: boolean | null) => (p === null ? 'SKIP' : p ? 'PASS' : 'FAIL');
const pad = (s: string | number, n: number) => String(s).padEnd(n);
const MAIN_IDS = ['TC-REL-01', 'TC-REL-02', 'TC-REL-03', 'TC-REL-04'];

/** Log đủ MỌI cột của bảng cam kết (ID, Characteristic, Metric, Threshold, Condition, Method, Owner) + bằng chứng chi tiết. */
export const formatReport = (r: ReportInput): string => {
    const byId = (id: string) => r.verdicts.find((v) => v.id === id);
    const main = MAIN_IDS.map((id) => byId(id) ?? { id, name: id, pass: null, detail: 'not executed' });
    const others = r.verdicts.filter((v) => v.id && !MAIN_IDS.includes(v.id));
    const overall = main.every((v) => v.pass === true) && others.every((v) => v.pass !== false) ? 'PASS' : 'FAIL';
    const m = calcMttr(r.incidents);
    const c = r.core;
    const L: string[] = [
        '--------------RELIABILITY NON-FUNCTIONAL TESTING--------------',
        `ID: ${NFR2.id}`,
        `Characteristic: ${NFR2.characteristic}`,
        `Metric: ${NFR2.metric}`,
        `Threshold (commitment): ${NFR2.thresholdVerbatim}`,
        `Threshold (quantified): ${thresholdText()}`,
        `Condition: ${r.condition}`,
        `Method: ${NFR2.method}`,
        `Owner: ${NFR2.owner}`,
        `Run at: ${r.startedAt.toISOString()}`,
        `Finished at: ${r.finishedAt.toISOString()} (duration ${((r.finishedAt.getTime() - r.startedAt.getTime()) / 1000).toFixed(1)} s)`,
        'Environment:', ...r.environment.map((e) => `  - ${e}`),
        'Measurement mode:', ...r.mode.map((e) => `  - ${e}`),
        'Final results:',
        ...main.map((v, i) => `  ${i + 1}. [${tag(v.pass)}] ${v.name}: ${v.detail}`),
        '',
        'Test case results:',
        `  ${pad('Status', 7)}${pad('ID', 11)}${pad('ms', 8)}Detail`,
        ...r.verdicts.map((v) => `  ${pad(tag(v.pass), 7)}${pad(v.id ?? '-', 11)}${pad(v.durationMs !== undefined ? Math.round(v.durationMs) : '-', 8)}${v.name}: ${v.detail}`),
        '',
        `Incident log (from uptime monitor): ${r.incidents.length} incident(s), MTTR=${m.mttrMin === null ? 'n/a' : m.mttrMin.toFixed(2) + ' min'}, max=${m.maxMin === null ? 'n/a' : m.maxMin.toFixed(0) + ' min'}, unresolved=${m.unresolved} (threshold MTTR < ${LIMITS.mttrMaxMin} min)`,
        ...(r.incidents.length
            ? r.incidents.map((i) => `    #${i.id} detected=${i.detectedAt} resolved=${i.resolvedAt ?? 'NOT RESOLVED'} duration=${i.durationMin} min${i.restartMs !== undefined ? ` real-restart=${i.restartMs.toFixed(0)} ms` : ''}${i.cause ? ` cause="${i.cause}"` : ''}`)
            : ['    (no incident)']),
        '',
        `Core-workflow test run: ${c?.executed ? `${c.passed} passed / ${c.failed} failed / ${c.skipped} skipped / ${c.suiteErrors} suite error(s); ${c.tests} tests in ${c.suites} suites (${(c.durationMs / 1000).toFixed(1)} s, exit code ${c.exitCode})` : `NOT EXECUTED - ${c?.note ?? 'no core run'}`}`,
    ];
    if (c?.executed) {
        L.push('  Coverage by committed workflow (a workflow with 0 tests would make "0 defects" meaningless):',
            `    ${pad('Workflow', 10)}${pad('Suites', 8)}${pad('Tests', 7)}${pad('Pass', 6)}${pad('Fail', 6)}${pad('Skip', 6)}Open defects`,
            ...summarizeByWorkflow(c).map((w) => `    ${pad(w.wf, 10)}${pad(w.suites, 8)}${pad(w.tests, 7)}${pad(w.passed, 6)}${pad(w.failed, 6)}${pad(w.skipped, 6)}${w.defects}`),
            '  Suites:',
            ...c.suiteStats.map((s) => `    [${s.failed || s.tests === 0 ? 'FAIL' : 'PASS'}] ${pad(s.file, 62)} ${s.passed}/${s.tests} passed, ${s.failed} failed, ${s.skipped} skipped, ${s.durationMs} ms`));
        if (c.skipped) L.push(`  WARNING: ${c.skipped} test(s) skipped/todo - not counted as defects but they are NOT evidence of correctness.`);
    }
    L.push('  Open critical defects:', ...(c?.defects.length ? c.defects.map((d) => `    - ${d.file} :: ${d.test} :: ${d.message}`) : [c?.executed ? '    (none)' : '    (unknown - core run not executed)']));
    L.push('',
        `AI-failure handling (mandatory ${LIMITS.aiFailureScenarios} scenarios): ${c ? aiFailurePassed(c) : 0}/${LIMITS.aiFailureScenarios} passed`,
        ...(c?.aiScenarios.length ? c.aiScenarios.map((s) => `    [${s.status === 'passed' ? 'PASS' : 'FAIL'}] ${s.title} (${s.durationMs} ms)`) : ['    (no scenario found)']),
        ...(c?.aiExtra.length ? [`  Supplementary resilience scenarios (not in the 10, but any failure is still a critical defect): ${c.aiExtra.filter((s) => s.status === 'passed').length}/${c.aiExtra.length} passed`, ...c.aiExtra.map((s) => `    [${s.status === 'passed' ? 'PASS' : 'FAIL'}] ${s.title} (${s.durationMs} ms)`)] : []),
        '', 'Staging evidence:', ...r.stagingLines.map((s) => `  ${s}`),
        '', 'Commitment traceability (NFR-2):',
        `  [${byId('TC-REL-01')?.pass === true && byId('TC-REL-08')?.pass !== true ? 'PASS, simulated only: "in staging" NOT evidenced' : tag(byId('TC-REL-01')?.pass ?? null)}] Availability >= 98%/month -> TC-REL-01 (simulated month) ${byId('TC-REL-08') ? `+ TC-REL-08 (real staging monitor: ${tag(byId('TC-REL-08')!.pass)})` : '+ TC-REL-08 (real staging monitor: NOT PROVIDED)'}`,
        `  [${tag(byId('TC-REL-02')?.pass ?? null)}] MTTR < 1 hour (incident log)     -> TC-REL-02`,
        `  [${tag(byId('TC-REL-03')?.pass ?? null)}] Zero open critical defects       -> TC-REL-03 (core-workflow runs, WF-01..05 coverage checked)`,
        `  [${tag(byId('TC-REL-04')?.pass ?? null)}] AI-failure handling              -> TC-REL-04 (TC-OBJ03-01..10)`,
        `  [${tag(byId('TC-REL-01')?.pass ?? null)}] Method: ping every minute        -> ${fmt(TOTAL_PINGS)} pings, 1 ping/min`,
        '', 'Limitations (read before citing this log as evidence):', ...r.limitations.map((s) => `  - ${s}`),
        ...r.extra.map((e) => `  ${e}`),
        `  OVERALL: ${overall}`,
        '--------------------------------------------------------------');
    return L.join('\n');
};
