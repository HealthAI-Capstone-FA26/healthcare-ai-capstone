#!/usr/bin/env node
/* eslint-disable */
/**
 * Uptime monitor thật cho NFR-2 ("Uptime monitor pings the health check every minute").
 * Chạy trên máy/VM luôn bật (hoặc cron/systemd/pm2) trỏ vào staging; ghi mỗi ping thành 1 dòng JSONL.
 *
 *   node tools/reliability/uptime-monitor.js https://<staging-host>/api/v1/health logs/nfr/reliability/staging-monitor.jsonl
 *   (tham số tuỳ chọn: --interval-sec=60  --timeout-ms=5000  --duration-days=30)
 *
 * Sau đó:  RELIABILITY_MONITOR_LOG=logs/nfr/reliability/staging-monitor.jsonl npm run test:nfr:reliability
 * "Up" = HTTP 200 và body JSON có status === "ok" (giống ping mô phỏng trong bài test).
 */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (k, d) => Number((args.find((a) => a.startsWith(`--${k}=`)) || '').split('=')[1]) || d;
const [url, out] = args.filter((a) => !a.startsWith('--'));
if (!url || !out) { console.error('Usage: uptime-monitor.js <health-url> <output.jsonl> [--interval-sec=60] [--timeout-ms=5000] [--duration-days=30]'); process.exit(2); }

const intervalMs = opt('interval-sec', 60) * 1000;
const timeoutMs = opt('timeout-ms', 5000);
const stopAt = Date.now() + opt('duration-days', 30) * 86_400_000;
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });

async function probe() {
  const t0 = Date.now();
  const e = { t: new Date(t0).toISOString(), ok: false };
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    e.status = res.status;
    const body = await res.json().catch(() => null);
    e.ok = res.status === 200 && body && body.status === 'ok';
  } catch (err) { e.error = String((err && err.cause && err.cause.code) || (err && err.name) || err); }
  e.ms = Date.now() - t0;
  fs.appendFileSync(out, JSON.stringify(e) + '\n'); // append-only: monitor khởi động lại vẫn giữ log cũ
  console.log(`${e.t} ${e.ok ? 'UP  ' : 'DOWN'} ${e.status ?? e.error} ${e.ms} ms`);
}

(async function loop() {
  while (Date.now() < stopAt) {
    const next = Date.now() + intervalMs;
    await probe();
    await new Promise((r) => setTimeout(r, Math.max(0, next - Date.now())));
  }
})();
