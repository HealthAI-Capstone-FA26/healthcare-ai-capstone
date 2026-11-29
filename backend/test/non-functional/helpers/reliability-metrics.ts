import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Cam kết NFR-2 (Reliability) — chép nguyên từ bảng cam kết, KHÔNG tự sửa chữ.
 * Các cột của bảng: ID | Quality attribute (Characteristic) | Metric | Threshold | Condition | Method | Owner.
 * (Cột Condition không có trong bảng cam kết Review 2 -> được định lượng hoá bên dưới từ các hằng số của bài test.)
 */
export const NFR2 = {
    id: 'NFR-2',
    characteristic: 'Reliability',
    metric: 'Availability, MTTR, number of open critical defects, and AI-failure handling',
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

/** File chứa 10 kịch bản AI-failure bắt buộc (OBJ-03) — dùng cho chỉ số "AI-failure handling". */
export const AI_FAILURE_SPEC = 'test/lab-test/obj03-ai-failure-handling.spec.ts';

// ------------------------------------------------------------------------------------------------ Availability / MTTR
export interface Incident {
    id: number;
    detectedAt: string; // ping lỗi đầu tiên
    resolvedAt: string | null; // ping thành công đầu tiên sau đó
    durationMin: number;
    resolved: boolean;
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

// ------------------------------------------------------------------------------------------------ Critical defects / AI failure
export interface Defect { file: string; test: string; message: string }
export interface CoreRun {
    executed: boolean; // false: jest con không sinh được kết quả -> KHÔNG thể khẳng định "0 lỗi"
    exitCode: number | null;
    suites: number;
    tests: number;
    passed: number;
    failed: number;
    suiteErrors: number; // suite không chạy nổi (lỗi compile/import) — tính là lỗi nghiêm trọng
    defects: Defect[];
    aiScenarios: { title: string; status: string }[];
    note: string;
}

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

/** Chạy jest con (--runInBand, reporter mặc định để không ghi đè logs/) rồi gom kết quả JSON. */
export const runCoreWorkflowTests = (root: string, files: string[], jestConfig?: string): CoreRun => {
    const empty: CoreRun = { executed: false, exitCode: null, suites: 0, tests: 0, passed: 0, failed: 0, suiteErrors: 0, defects: [], aiScenarios: [], note: '' };
    const jestBin = path.join(path.dirname(require.resolve('jest/package.json')), 'bin', 'jest.js');
    const outFile = path.join(os.tmpdir(), `reliability-core-${process.pid}-${Date.now()}.json`);
    // --testTimeout: vài spec (vd TC-OBJ02-07: 6 recording x 1,5s ≈ 9s) chạy tuần tự lâu hơn timeout mặc định 5s của jest -> nâng lên để
    // timeout của khung test không bị tính nhầm là "lỗi nghiêm trọng" của sản phẩm.
    const timeoutMs = Number(process.env.RELIABILITY_TEST_TIMEOUT_MS) || 60_000;
    const args = [jestBin, '--runTestsByPath', ...files, '--runInBand', '--ci', '--silent', '--reporters=default', `--testTimeout=${timeoutMs}`, '--json', `--outputFile=${outFile}`];
    if (jestConfig) args.push('--config', jestConfig);

    const proc = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test', RELIABILITY_NESTED: '1' }, maxBuffer: 64 * 1024 * 1024 });
    if (!fs.existsSync(outFile)) {
        return { ...empty, exitCode: proc.status, note: `jest con không sinh kết quả: ${(proc.stderr || proc.error?.message || '').slice(-400)}` };
    }
    const json = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    fs.rmSync(outFile, { force: true });

    const run: CoreRun = { ...empty, executed: true, exitCode: proc.status, suites: json.numTotalTestSuites, tests: json.numTotalTests, passed: json.numPassedTests, failed: json.numFailedTests };
    for (const suite of json.testResults as any[]) {
        const rel = path.relative(root, suite.name).split(path.sep).join('/');
        const asserts = suite.assertionResults as any[];
        if (suite.status === 'failed' && asserts.length === 0) {
            run.suiteErrors++;
            run.defects.push({ file: rel, test: '(suite không chạy được)', message: String(suite.message || '').replace(/\u001b\[[0-9;]*m/g, '').trim().slice(0, 300) });
        }
        for (const a of asserts) {
            if (a.status === 'failed') run.defects.push({ file: rel, test: a.fullName, message: (a.failureMessages || []).join(' ').replace(/\u001b\[[0-9;]*m/g, '').trim().slice(0, 300) });
            if (rel === AI_FAILURE_SPEC && /^TC-OBJ03-(0[1-9]|10)\b/.test(a.title)) run.aiScenarios.push({ title: a.title, status: a.status });
        }
    }
    return run;
};

export const countOpenCriticalDefects = (run: CoreRun) => (run.executed ? run.defects.length : Number.POSITIVE_INFINITY);
export const aiFailurePassed = (run: CoreRun) => run.aiScenarios.filter((s) => s.status === 'passed').length;

// ------------------------------------------------------------------------------------------------ Log
export interface Verdict { name: string; pass: boolean | null; detail: string }
export interface ReportInput {
    startedAt: Date;
    condition: string;
    verdicts: Verdict[];
    incidents: Incident[];
    defects: Defect[];
    extra: string[];
}

const fmt = (n: number) => n.toLocaleString('en-US');
export const thresholdText = () =>
    `Availability >= ${LIMITS.availabilityMinPct}%/month in staging (downtime <= ${MAX_DOWNTIME_MIN} of ${fmt(TOTAL_PINGS)} min); ` +
    `MTTR < ${LIMITS.mttrMaxMin} min (1 hour); open critical defects = ${LIMITS.maxOpenCriticalDefects}; ` +
    `AI-failure handling = ${LIMITS.aiFailureScenarios}/${LIMITS.aiFailureScenarios} failure scenarios keep the outpatient flow running`;

/** Log theo đúng cấu trúc yêu cầu + đủ MỌI cột của bảng cam kết (ID, Characteristic, Metric, Threshold, Condition, Method, Owner). */
export const formatReport = (r: ReportInput): string => {
    const overall = r.verdicts.every((v) => v.pass === true) ? 'PASS' : 'FAIL';
    const lines = [
        '--------------RELIABILITY NON-FUNCTIONAL TESTING--------------',
        `ID: ${NFR2.id}`,
        `Characteristic: ${NFR2.characteristic}`,
        `Metric: ${NFR2.metric}`,
        `Threshold: ${thresholdText()}`,
        `Condition: ${r.condition}`,
        `Method: ${NFR2.method}`,
        `Owner: ${NFR2.owner}`,
        `Run at: ${r.startedAt.toISOString()}`,
        'Final results:',
        ...r.verdicts.map((v, i) => `  ${i + 1}. [${v.pass === null ? 'SKIP' : v.pass ? 'PASS' : 'FAIL'}] ${v.name}: ${v.detail}`),
        '  Incident log (from uptime monitor):',
        ...(r.incidents.length
            ? r.incidents.map((i) => `    #${i.id} detected=${i.detectedAt} resolved=${i.resolvedAt ?? 'NOT RESOLVED'} duration=${i.durationMin} min`)
            : ['    (no incident)']),
        '  Open critical defects:',
        ...(r.defects.length ? r.defects.map((d) => `    - ${d.file} :: ${d.test} :: ${d.message}`) : ['    (none)']),
        ...r.extra.map((e) => `  ${e}`),
        `  OVERALL: ${overall}`,
        '--------------------------------------------------------------',
    ];
    return lines.join('\n');
};