import * as fs from 'fs';
import * as path from 'path';

export type Severity = 'critical' | 'high' | 'medium' | 'info';
export interface Finding {
  id: string;
  severity: Severity;
  metric: 'M1' | 'M2' | 'M3' | 'M4';
  target: string; // "METHOD path" hoặc file
  description: string;
  repro: string;
}

/** Kết quả chi tiết của từng test (it) — ghi ra console, file .log và .json. */
export interface TestRecord {
  id: string; // TC-NFR3-xx (rút ra từ tên test / tên describe cha), '-' nếu không có
  name: string; // tên `it`
  fullName: string; // describe + it
  status: 'PASS' | 'FAIL';
  durationMs: number;
  details: string[]; // bằng chứng/số liệu đo được (rc.detail / rc.note / rc.selfCheck)
  error?: string; // thông điệp lỗi khi FAIL
}

export const OUT_DIR = path.resolve(__dirname, '../../../../logs/nfr/security');
const PARTIAL_DIR = path.join(OUT_DIR, 'partial');
const DETAIL_DIR = path.join(OUT_DIR, 'detail');

const ID_RE = /TC-NFR3-[A-Z]+-\d+[a-z]?/;
const ANSI_RE = /\u001b\[[0-9;]*m/g;
const SEP = '─'.repeat(100);

const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
const oneLine = (s: string, max = 110) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function formatTest(t: TestRecord): string {
  const lines = [`[${t.status}] ${pad(t.id, 16)} ${String(t.durationMs).padStart(6)} ms  ${oneLine(t.name)}`];
  for (const d of t.details) lines.push(`        • ${d}`);
  if (t.error) {
    lines.push('        ✗ ' + t.error.split('\n').slice(0, 12).join('\n          '));
  }
  return lines.join('\n');
}

export class ResultCollector {
  metrics: Record<string, any> = {};
  findings: Finding[] = [];
  selfChecks: Record<string, 'PASS' | 'FAIL'> = {};
  notes: string[] = [];
  tests: TestRecord[] = [];
  private current: TestRecord | null = null;
  private readonly startedAt = Date.now();

  constructor(private readonly name: string) {
    this.installTestLogger();
  }

  metric(key: string, value: any) {
    this.metrics[key] = value;
  }
  finding(f: Finding) {
    if (!this.findings.find((x) => x.id === f.id)) this.findings.push(f);
    this.attach(`FINDING ${f.id} [${f.severity}] ${f.target}: ${f.description}`);
  }
  selfCheck(id: string, ok: boolean) {
    this.selfChecks[id] = ok ? 'PASS' : 'FAIL';
    this.attach(`self-check ${id} = ${this.selfChecks[id]}`);
  }
  note(n: string) {
    this.notes.push(n);
    this.attach(n);
  }
  private attach(text: string) {
    if (this.current) this.current.details.push(text);
  }
  /** Ghi 1 dòng bằng chứng gắn với test đang chạy (nếu gọi ngoài test thì chỉ lưu vào notes). */
  detail(text: string) {
    if (this.current) this.current.details.push(text);
    else this.notes.push(text);
  }

  flush() {
    fs.mkdirSync(PARTIAL_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(PARTIAL_DIR, `${this.name}.json`),
      JSON.stringify({ name: this.name, metrics: this.metrics, findings: this.findings, selfChecks: this.selfChecks, notes: this.notes, tests: this.tests }, null, 2),
    );
  }

  /**
   * Bọc it/test toàn cục: đo thời gian, ghi PASS/FAIL + bằng chứng cho từng test và in ra ngay khi test xong.
   * Không đổi hành vi test (lỗi vẫn được ném lại nguyên vẹn).
   */
  private installTestLogger() {
    const g: any = global;
    if (g.__nfr3LoggerInstalled) return;
    g.__nfr3LoggerInstalled = true;

    const wrap = (orig: any) => {
      const wrapped: any = (name: string, fn?: any, timeout?: number) => {
        if (typeof fn !== 'function' || fn.length > 0) return orig(name, fn, timeout); // todo / dùng callback `done`
        const self = this;
        return orig(
          name,
          async function (this: any) {
            const fullName: string = g.expect?.getState?.().currentTestName ?? name;
            const rec: TestRecord = {
              id: (ID_RE.exec(name) ?? ID_RE.exec(fullName))?.[0] ?? '-',
              name,
              fullName,
              status: 'PASS',
              durationMs: 0,
              details: [],
            };
            self.current = rec;
            const t0 = Date.now();
            try {
              await fn.apply(this);
            } catch (e: any) {
              rec.status = 'FAIL';
              rec.error = String(e?.message ?? e).replace(ANSI_RE, '').slice(0, 1500);
              throw e;
            } finally {
              rec.durationMs = Date.now() - t0;
              self.current = null;
              self.tests.push(rec);
              process.stdout.write(`${formatTest(rec)}\n`);
            }
          },
          timeout,
        );
      };
      for (const k of Object.keys(orig)) wrapped[k] = orig[k]; // skip / only / each / todo / failing
      return wrapped;
    };
    g.it = wrap(g.it);
    g.test = wrap(g.test);

    // afterAll cấp gốc chạy SAU afterAll của describe (nơi gọi flush) → mọi test đã xong.
    g.afterAll(() => this.finish());
  }

  private finish() {
    const pass = this.tests.filter((t) => t.status === 'PASS').length;
    const fail = this.tests.length - pass;
    const secs = ((Date.now() - this.startedAt) / 1000).toFixed(1);
    const header = `SECURITY DETAIL — ${this.name}   total ${this.tests.length}, passed ${pass}, failed ${fail}   (${secs}s)`;
    const table = this.tests.map((t) => `${pad(t.status, 5)} ${pad(t.id, 16)} ${String(t.durationMs).padStart(6)} ms  ${oneLine(t.name, 90)}`);
    const body = [SEP, header, SEP, ...this.tests.map(formatTest), SEP, 'SUMMARY', ...table, SEP].join('\n');

    fs.mkdirSync(DETAIL_DIR, { recursive: true });
    fs.writeFileSync(path.join(DETAIL_DIR, `${this.name}.log`), `${body}\n`);
    fs.writeFileSync(
      path.join(DETAIL_DIR, `${this.name}.json`),
      JSON.stringify({ name: this.name, total: this.tests.length, passed: pass, failed: fail, durationSec: Number(secs), tests: this.tests }, null, 2),
    );
    process.stdout.write(`\n${[SEP, header, SEP, ...table, SEP].join('\n')}\n`);
  }
}
