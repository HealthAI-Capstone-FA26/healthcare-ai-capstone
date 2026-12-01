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

export const OUT_DIR = path.resolve(__dirname, '../../../../logs/nfr/security');
const PARTIAL_DIR = path.join(OUT_DIR, 'partial');

export class ResultCollector {
  metrics: Record<string, any> = {};
  findings: Finding[] = [];
  selfChecks: Record<string, 'PASS' | 'FAIL'> = {};
  notes: string[] = [];
  constructor(private readonly name: string) {}

  metric(key: string, value: any) {
    this.metrics[key] = value;
  }
  finding(f: Finding) {
    if (!this.findings.find((x) => x.id === f.id)) this.findings.push(f);
  }
  selfCheck(id: string, ok: boolean) {
    this.selfChecks[id] = ok ? 'PASS' : 'FAIL';
  }
  note(n: string) {
    this.notes.push(n);
  }
  flush() {
    fs.mkdirSync(PARTIAL_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(PARTIAL_DIR, `${this.name}.json`),
      JSON.stringify({ name: this.name, metrics: this.metrics, findings: this.findings, selfChecks: this.selfChecks, notes: this.notes }, null, 2),
    );
  }
}
