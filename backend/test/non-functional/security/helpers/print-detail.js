#!/usr/bin/env node
/**
 * Gộp kết quả chi tiết của 5 spec security (logs/nfr/security/detail/*.json) thành 1 báo cáo:
 *   - in bảng ra console
 *   - ghi detail-report.md và detail-report.csv (mở được bằng Excel, UTF-8 BOM) cạnh thư mục detail/
 * Chạy sau khi test xong:  node <thư mục này>/print-detail.js
 */
const fs = require('fs');
const path = require('path');

const OUT_DIR = path.resolve(__dirname, '../../../../logs/nfr/security');
const DETAIL_DIR = path.join(OUT_DIR, 'detail');
if (!fs.existsSync(DETAIL_DIR)) {
  console.error(`Không thấy ${DETAIL_DIR} — hãy chạy test security trước.`);
  process.exit(1);
}

const files = fs.readdirSync(DETAIL_DIR).filter((f) => f.endsWith('.json'));
const rows = [];
for (const f of files) {
  const j = JSON.parse(fs.readFileSync(path.join(DETAIL_DIR, f), 'utf8'));
  for (const t of j.tests) rows.push({ file: j.name, ...t });
}
const key = (id) => {
  const m = /TC-NFR3-([A-Z]+)-(\d+)([a-z]?)/.exec(id);
  return m ? [m[1], Number(m[2]), m[3]] : ['~', 0, id];
};
rows.sort((a, b) => {
  const x = key(a.id), y = key(b.id);
  return x[0].localeCompare(y[0]) || x[1] - y[1] || String(x[2]).localeCompare(String(y[2]));
});

const total = rows.length;
const failed = rows.filter((r) => r.status !== 'PASS').length;
const pad = (s, n) => (String(s).length >= n ? String(s) : String(s) + ' '.repeat(n - String(s).length));
const one = (s, n) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

console.log('='.repeat(110));
console.log(`SECURITY NFR-3 — CHI TIẾT TỪNG TEST: ${total} test, ${total - failed} passed, ${failed} failed`);
console.log('='.repeat(110));
for (const r of rows) {
  console.log(`[${r.status}] ${pad(r.id, 16)} ${String(r.durationMs).padStart(6)} ms  ${one(r.name, 80)}`);
  for (const d of r.details) console.log(`        • ${one(d, 200)}`);
  if (r.error) console.log(`        ✗ ${one(r.error, 300)}`);
}
console.log('='.repeat(110));

// Markdown
const md = ['# Security NFR-3 — detailed results', '', `Total ${total}, passed ${total - failed}, failed ${failed}`, '',
  '| Status | Test Case ID | Test | ms | Evidence |', '|---|---|---|---:|---|'];
for (const r of rows) {
  const ev = r.details.concat(r.error ? [`ERROR: ${r.error}`] : []).map((d) => one(d, 400).replace(/\|/g, '\\|')).join('<br>');
  md.push(`| ${r.status} | ${r.id} | ${one(r.name, 120).replace(/\|/g, '\\|')} | ${r.durationMs} | ${ev} |`);
}
fs.writeFileSync(path.join(OUT_DIR, 'detail-report.md'), md.join('\n') + '\n');

// CSV (Excel-friendly)
const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const csv = [['Test Case ID', 'Test', 'Status', 'Duration (ms)', 'Evidence', 'Error', 'Spec file'].map(q).join(',')];
for (const r of rows) csv.push([r.id, r.name, r.status, r.durationMs, r.details.join('\n'), r.error || '', r.file].map(q).join(','));
fs.writeFileSync(path.join(OUT_DIR, 'detail-report.csv'), '\uFEFF' + csv.join('\r\n') + '\r\n');

console.log(`Đã ghi: ${path.join(OUT_DIR, 'detail-report.md')}\n        ${path.join(OUT_DIR, 'detail-report.csv')}`);
process.exit(failed ? 1 : 0);
