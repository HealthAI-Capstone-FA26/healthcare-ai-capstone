import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * OBJ-01 — "Digitalize the cardiology outpatient workflow in one EMR" (Linked problem: PB-01)
 * Dựa theo SEP490_Report1_Project_Introduction.docx (Section 7, Table 7) & SEP490_FA26SE296_R2_Commitment.docx (Section 6):
 *   - Metric       : Main workflows running end-to-end on staging with seeded data
 *   - Target       : 5/5 workflows; all main demo scenarios pass; >= 80% exception scenarios pass
 *   - How measured : Workflow demonstration (Workflow CI Tests: WF-01, WF-02, WF-03, WF-04, WF-05)
 *
 * Mapping từ Report 2 (Commitment Section 6.1..6.5) sang các file E2E thực tế:
 *   - WF-01: appointment-registration.e2e-spec.ts + vitals.e2e-spec.ts (DS-01 Main + exception cases)
 *   - WF-02: wf02-initial-exam-payment.e2e-spec.ts (DS-03 Main + DS-04 Exception)
 *   - WF-03: wf03-lab-testing.e2e-spec.ts           (DS-05 Main + DS-06 Exception)
 *   - WF-04: wf04-post-test-consultation.e2e-spec.ts (DS-07 Main + DS-08 Exception)
 *   - WF-05: wf05-account-patient-portal.e2e-spec.ts (DS-09 Main + DS-10 Exception)
 */

interface WorkflowSpec {
  id: 'WF-01' | 'WF-02' | 'WF-03' | 'WF-04' | 'WF-05';
  name: string;
  mainScenarioId: string;
  exceptionScenarioId: string;
  files: string[];
}

interface WorkflowOutcome {
  id: string;
  name: string;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  workflowPassed: boolean;
  mainPassed: boolean;
  exceptionPassed: boolean;
  exceptionRatePct: number;
}

const WORKFLOWS: WorkflowSpec[] = [
  {
    id: 'WF-01',
    name: 'Patient Registration, Reception, Queue & Vital Signs',
    mainScenarioId: 'DS-01',
    exceptionScenarioId: 'DS-02/Ex',
    files: ['test/e2e/appointment-registration.e2e-spec.ts', 'test/e2e/vitals.e2e-spec.ts'],
  },
  {
    id: 'WF-02',
    name: 'Initial Doctor Examination, Test Ordering & Payment',
    mainScenarioId: 'DS-03',
    exceptionScenarioId: 'DS-04',
    files: ['test/e2e/wf02-initial-exam-payment.e2e-spec.ts'],
  },
  {
    id: 'WF-03',
    name: 'Paraclinical Lab Testing & ECG AI Anomaly Detection',
    mainScenarioId: 'DS-05',
    exceptionScenarioId: 'DS-06',
    files: ['test/e2e/wf03-lab-testing.e2e-spec.ts'],
  },
  {
    id: 'WF-04',
    name: 'Final Consultation, Diagnosis, E-Prescription & Follow-up',
    mainScenarioId: 'DS-07',
    exceptionScenarioId: 'DS-08',
    files: ['test/e2e/wf04-post-test-consultation.e2e-spec.ts'],
  },
  {
    id: 'WF-05',
    name: 'Account Registration, Profile Linking & Patient Portal',
    mainScenarioId: 'DS-09',
    exceptionScenarioId: 'DS-10',
    files: ['test/e2e/wf05-account-patient-portal.e2e-spec.ts'],
  },
];

export function evaluateObj01(outcomes: WorkflowOutcome[]) {
  const workflowsPassed = outcomes.filter((o) => o.workflowPassed).length;
  const mainPassedCount = outcomes.filter((o) => o.mainPassed).length;
  const exceptionPassedCount = outcomes.filter((o) => o.exceptionPassed).length;

  const allWorkflowsPass = outcomes.length === 5 && workflowsPassed === 5;
  const allMainPass = outcomes.length === 5 && mainPassedCount === outcomes.length;
  const exceptionPct = outcomes.length ? (exceptionPassedCount / outcomes.length) * 100 : 0;
  const exceptionTargetMet = exceptionPct >= 80;

  return {
    workflowsPassed,
    totalWorkflows: outcomes.length,
    mainPassedCount,
    exceptionPassedCount,
    exceptionPct,
    allWorkflowsPass,
    allMainPass,
    exceptionTargetMet,
    overallPass: allWorkflowsPass && allMainPass && exceptionTargetMet,
  };
}

function isExceptionAssertion(title: string, ancestors: string[]): boolean {
  const joined = `${ancestors.join(' ')} ${title}`;
  return /exception|DS-02|DS-04|DS-06|DS-08|DS-10|\[Validation\]|\[RBAC\]/i.test(joined);
}

function runE2eJson(backendDir: string, outFile: string) {
  const jestBin = require.resolve('jest/bin/jest');
  const res = spawnSync(
    process.execPath,
    [jestBin, '--config', 'test/jest-e2e.json', '--runInBand', '--ci', '--json', `--outputFile=${outFile}`],
    { cwd: backendDir, encoding: 'utf8', timeout: 600_000 },
  );
  if (!fs.existsSync(outFile)) {
    throw new Error(`Không tìm thấy file JSON kết quả Jest E2E tại ${outFile} (exit=${res.status}): ${res.stderr}`);
  }
  return JSON.parse(fs.readFileSync(outFile, 'utf8'));
}

describe('OBJ-01 · Workflow CI Tests (WF-01..WF-05)', () => {
  const backendDir = path.resolve(__dirname, '../..');
  const jsonOut = path.join(backendDir, 'logs', 'obj01-e2e-results.json');
  let outcomes: WorkflowOutcome[] = [];
  let summary: ReturnType<typeof evaluateObj01>;

  beforeAll(() => {
    fs.mkdirSync(path.dirname(jsonOut), { recursive: true });
    const report = runE2eJson(backendDir, jsonOut);
    const resultsByFile = new Map<string, any>();
    for (const tr of report.testResults ?? []) {
      const rel = path.relative(backendDir, tr.name).replace(/\\/g, '/');
      resultsByFile.set(rel, tr);
    }

    outcomes = WORKFLOWS.map((wf) => {
      let totalTests = 0;
      let passedTests = 0;
      let failedTests = 0;
      let mainTotal = 0;
      let mainFailed = 0;
      let exTotal = 0;
      let exFailed = 0;
      let allFilesRan = true;

      for (const file of wf.files) {
        const tr = resultsByFile.get(file);
        if (!tr || tr.status === 'failed' && (tr.assertionResults?.length ?? 0) === 0) {
          allFilesRan = false;
        }
        for (const a of tr?.assertionResults ?? []) {
          totalTests++;
          const ok = a.status === 'passed';
          if (ok) passedTests++;
          else failedTests++;

          if (isExceptionAssertion(a.title, a.ancestorTitles ?? [])) {
            exTotal++;
            if (!ok) exFailed++;
          } else {
            mainTotal++;
            if (!ok) mainFailed++;
          }
        }
      }

      const mainPassed = allFilesRan && mainTotal > 0 && mainFailed === 0;
      const exceptionPassed = allFilesRan && exTotal > 0 && exFailed === 0;
      const exceptionRatePct = exTotal > 0 ? ((exTotal - exFailed) / exTotal) * 100 : 0;
      const workflowPassed = allFilesRan && totalTests > 0 && failedTests === 0;

      return {
        id: wf.id,
        name: wf.name,
        totalTests,
        passedTests,
        failedTests,
        workflowPassed,
        mainPassed,
        exceptionPassed,
        exceptionRatePct,
      };
    });

    summary = evaluateObj01(outcomes);

    const lines = [
      '',
      '--------------OBJ-01 WORKFLOW CI TESTING--------------',
      'ID: OBJ-01 (Linked problem: PB-01)',
      'Objective: Digitalize the cardiology outpatient workflow in one EMR',
      'Metric: Main workflows running end-to-end on staging with seeded data',
      'Target: 5/5 workflows; all main demo scenarios pass; >= 80% exception scenarios pass',
      `Run at: ${new Date().toISOString()}`,
      'Workflow breakdown:',
      ...outcomes.map(
        (o) =>
          `  - ${o.id} (${o.name}): ${o.passedTests}/${o.totalTests} passed | Main=${o.mainPassed ? 'PASS' : 'FAIL'} | Exception=${o.exceptionPassed ? 'PASS' : 'FAIL'} (${o.exceptionRatePct.toFixed(0)}%)`,
      ),
      `Final results:`,
      `  1. [${summary.allWorkflowsPass ? 'PASS' : 'FAIL'}] Workflows passing: ${summary.workflowsPassed}/${summary.totalWorkflows} (target 5/5)`,
      `  2. [${summary.allMainPass ? 'PASS' : 'FAIL'}] Main demo scenarios: ${summary.mainPassedCount}/${summary.totalWorkflows} (target 100%)`,
      `  3. [${summary.exceptionTargetMet ? 'PASS' : 'FAIL'}] Exception scenarios: ${summary.exceptionPassedCount}/${summary.totalWorkflows} (${summary.exceptionPct.toFixed(1)}%, target >= 80%)`,
      `  OVERALL: ${summary.overallPass ? 'PASS' : 'FAIL'}`,
      '------------------------------------------------------',
      '',
    ];
    // eslint-disable-next-line no-console
    console.log(lines.join('\n'));
  }, 600_000);

  it('TC-OBJ01-01: 5/5 workflows (WF-01..WF-05) execute and pass end-to-end', () => {
    expect(summary.totalWorkflows).toBe(5);
    expect(summary.workflowsPassed).toBe(5);
    expect(summary.allWorkflowsPass).toBe(true);
  });

  it('TC-OBJ01-02: 100% of main demo scenarios (DS-01, DS-03, DS-05, DS-07, DS-09) pass', () => {
    expect(summary.mainPassedCount).toBe(5);
    expect(summary.allMainPass).toBe(true);
  });

  it('TC-OBJ01-03: >= 80% of exception scenarios pass', () => {
    expect(summary.exceptionPct).toBeGreaterThanOrEqual(80);
    expect(summary.exceptionTargetMet).toBe(true);
  });

  it('TC-OBJ01-04 [self-check]: evaluator fails when < 5/5 workflows or < 80% exception scenarios pass', () => {
    const allOk: WorkflowOutcome[] = WORKFLOWS.map((wf) => ({
      id: wf.id,
      name: wf.name,
      totalTests: 10,
      passedTests: 10,
      failedTests: 0,
      workflowPassed: true,
      mainPassed: true,
      exceptionPassed: true,
      exceptionRatePct: 100,
    }));

    const oneWfFail = allOk.map((o, idx) =>
      idx === 4 ? { ...o, workflowPassed: false, exceptionPassed: false } : o,
    );
    const bad = evaluateObj01(oneWfFail);
    expect(bad.allWorkflowsPass).toBe(false);
    expect(bad.overallPass).toBe(false);

    const twoExceptionsFail = allOk.map((o, idx) =>
      idx >= 3 ? { ...o, exceptionPassed: false } : o,
    );
    const badEx = evaluateObj01(twoExceptionsFail);
    expect(badEx.exceptionPct).toBe(60);
    expect(badEx.exceptionTargetMet).toBe(false);
    expect(badEx.overallPass).toBe(false);
  });
});
