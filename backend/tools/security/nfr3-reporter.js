/* eslint-disable */
// Jest reporter cho NFR-3 Security. Gộp kết quả từng spec (logs/nfr/security/partial/*.json) + trạng thái test
// thành báo cáo cuối: in ra console và ghi logs/nfr/security/nfr3-report.{txt,json}. Không có dữ liệu = FAIL.
const fs = require("fs");
const path = require("path");

const OUT = path.resolve(__dirname, "../../logs/nfr/security");
const PARTIAL = path.join(OUT, "partial");

class Nfr3Reporter {
  constructor() {
    this.tests = [];
  }
  onRunStart() {
    fs.mkdirSync(PARTIAL, { recursive: true });
    for (const f of fs.readdirSync(PARTIAL))
      fs.rmSync(path.join(PARTIAL, f), { force: true }); // tránh dùng số liệu cũ
  }
  onTestResult(_test, result) {
    for (const t of result.testResults)
      this.tests.push({ title: t.fullName || t.title, status: t.status });
  }
  onRunComplete() {
    const parts = {};
    for (const f of fs.existsSync(PARTIAL) ? fs.readdirSync(PARTIAL) : []) {
      const j = JSON.parse(fs.readFileSync(path.join(PARTIAL, f), "utf8"));
      parts[j.name] = j;
    }
    const m = (spec, key) =>
      (parts[spec] && parts[spec].metrics && parts[spec].metrics[key]) || null;
    const failedOf = (prefix) =>
      this.tests.filter(
        (t) => t.title.includes(prefix) && t.status === "failed",
      ).length;
    const ranOf = (prefix) =>
      this.tests.filter((t) => t.title.includes(prefix)).length;

    const M1 = m("ac-rbac", "M1");
    const M1a = m("ac-auth", "M1_auth");
    const M2 = m("enc", "M2");
    const M3 = m("aud", "M3");
    const M4 = m("con", "M4");

    const lines = [];
    const metricRes = {};
    const fmt = (ok) => (ok ? "PASS" : "FAIL");

    // ---- M1
    let m1ok = false;
    if (M1 && M1a) {
      m1ok =
        M1.cells > 0 &&
        M1.cells === M1.principals * M1.endpoints &&
        M1.correct === M1.total &&
        M1.falseAllow === 0 &&
        M1.falseDeny === 0 &&
        M1.decoratorWithoutGuard.length === 0 &&
        M1.publicExtra.length === 0 &&
        M1a.jwtPassed === M1a.jwtCases &&
        failedOf("TC-NFR3-AC-") === 0;
    }
    metricRes.M1 = {
      pass: m1ok,
      line: M1
        ? `Access control: ${M1.correct}/${M1.total} cells correct (${M1.principals} principals x ${M1.endpoints} endpoints), false-allow ${M1.falseAllow} (critical ${M1.criticalFalseAllow}), false-deny ${M1.falseDeny}, denied-by-handler-only ${M1.handlerOnlyDenied}, decorator-without-guard ${M1.decoratorWithoutGuard.length}, public-outside-allow-list ${M1.publicExtra.length}` +
          (M1a
            ? `, JWT/refresh cases ${M1a.jwtPassed}/${M1a.jwtCases}`
            : ", JWT cases: no data") +
          " (threshold 100%)"
        : "Access control: NO DATA (spec did not run)",
    };

    // ---- M2
    let m2ok = false;
    if (M2) {
      m2ok =
        M2.keysStored > 0 &&
        M2.formatOk === M2.keysStored &&
        M2.independentRoundTrip === M2.keysStored &&
        M2.plaintextLeaks === 0 &&
        M2.tamperTotal > 0 &&
        M2.tamperDetected === M2.tamperTotal &&
        M2.ivCollisions === 0 &&
        failedOf("TC-NFR3-ENC-") === 0;
    }
    metricRes.M2 = {
      pass: m2ok,
      line: M2
        ? `Encryption coverage: ${M2.formatOk}/${M2.keysStored} private keys stored as AES-256-GCM (${M2.writePaths} write paths, ${M2.columns} columns), plaintext leaks ${M2.plaintextLeaks}, tamper detected ${M2.tamperDetected}/${M2.tamperTotal}, IV collisions ${M2.ivCollisions}/${M2.ivSamples}`
        : "Encryption coverage: NO DATA (spec did not run)",
    };

    // ---- M3
    let m3ok = false;
    if (M3) {
      m3ok =
        M3.phiAudited === M3.phiEndpoints &&
        M3.deniedLogged === M3.deniedTotal &&
        M3.sensitiveLeaks === 0 &&
        M3.nonHttpAudited === M3.nonHttpActors &&
        failedOf("TC-NFR3-AUD-") === 0;
    }
    metricRes.M3 = {
      pass: m3ok,
      line: M3
        ? `Audit logging: ${M3.phiAudited}/${M3.phiEndpoints} PHI endpoints audited correctly, denied (401/403) logged ${M3.deniedLogged}/${M3.deniedTotal} (PHI only ${M3.deniedPhiLogged}/${M3.deniedPhiTotal}), sensitive-value leaks ${M3.sensitiveLeaks}, non-HTTP actors audited ${M3.nonHttpAudited}/${M3.nonHttpActors}`
        : "Audit logging: NO DATA (spec did not run)",
    };

    // ---- M4
    let m4ok = false;
    if (M4)
      m4ok =
        M4.gatedCorrect === M4.gatedCases &&
        M4.gatedCases > 0 &&
        M4.aiTrainingGate === "PASS" &&
        failedOf("TC-NFR3-CON-") === 0;
    metricRes.M4 = {
      pass: m4ok,
      line: M4
        ? `Consent enforcement: ${M4.gatedCorrect}/${M4.gatedCases} gated cases correct, AI-training gate: ${M4.aiTrainingGate}`
        : "Consent enforcement: NO DATA (spec did not run)",
    };

    // ---- findings
    const findings = [];
    for (const p of Object.values(parts))
      for (const f of p.findings || []) findings.push(f);
    const sevRank = { critical: 0, high: 1, medium: 2, info: 3 };
    findings.sort(
      (a, b) =>
        sevRank[a.severity] - sevRank[b.severity] || a.id.localeCompare(b.id),
    );
    const critical = findings.filter((f) => f.severity === "critical");
    const high = findings.filter((f) => f.severity === "high");
    const m5ok =
      Object.keys(parts).length === 4 + 0 || Object.keys(parts).length >= 4
        ? critical.length === 0
        : false;

    // ---- self-check
    const self = {};
    for (const p of Object.values(parts))
      Object.assign(self, p.selfChecks || {});
    const selfIds = [
      "TC-NFR3-AC-07",
      "TC-NFR3-ENC-08",
      "TC-NFR3-AUD-08",
      "TC-NFR3-CON-07",
    ];
    const selfOk = selfIds.every((id) => self[id] === "PASS");

    const allPass =
      metricRes.M1.pass &&
      metricRes.M2.pass &&
      metricRes.M3.pass &&
      metricRes.M4.pass &&
      m5ok &&
      selfOk;

    lines.push("--------------SECURITY NON-FUNCTIONAL TESTING--------------");
    lines.push("ID: NFR-3");
    lines.push("Owner: Nguyễn Bá Anh Nguyên, Khưu Trọng Quân");
    lines.push(`Run at: ${new Date().toISOString()}`);
    lines.push("Final results:");
    lines.push(`  1. [${fmt(metricRes.M1.pass)}] ${metricRes.M1.line}`);
    lines.push(`  2. [${fmt(metricRes.M2.pass)}] ${metricRes.M2.line}`);
    lines.push(`  3. [${fmt(metricRes.M3.pass)}] ${metricRes.M3.line}`);
    lines.push(`  4. [${fmt(metricRes.M4.pass)}] ${metricRes.M4.line}`);
    lines.push(
      `  5. [${fmt(m5ok)}] Open critical defects: ${critical.length} (threshold = 0); high: ${high.length}`,
    );
    if (critical.length) {
      lines.push("Open critical defects:");
      for (const f of critical)
        lines.push(`  ${f.id}  ${f.target}  — ${f.description}`);
    }
    if (high.length) {
      lines.push("Open high defects:");
      for (const f of high)
        lines.push(`  ${f.id}  ${f.target}  — ${f.description}`);
    }
    const lower = findings.filter(
      (f) => f.severity === "medium" || f.severity === "info",
    );
    if (lower.length) {
      lines.push("Informational / medium (do not affect thresholds):");
      for (const f of lower)
        lines.push(`  ${f.id}  ${f.target}  — ${f.description}`);
    }
    lines.push(
      `Negative controls (self-check): ${selfIds.map((id) => `${id}=${self[id] || "NO DATA"}`).join(", ")}`,
    );
    lines.push(
      `Test cases run: ${this.tests.length} (failed ${this.tests.filter((t) => t.status === "failed").length}); ${ranOf("TC-NFR3-")} carry TC-NFR3 ids`,
    );
    lines.push(`OVERALL: ${allPass ? "PASS" : "FAIL"}`);
    lines.push("-----------------------------------------------------------");

    const text = lines.join("\n");
    console.log("\n" + text + "\n");
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, "nfr3-report.txt"), text + "\n");
    fs.writeFileSync(
      path.join(OUT, "nfr3-report.json"),
      JSON.stringify(
        {
          id: "NFR-3",
          owner: "Nguyễn Bá Anh Nguyên, Khưu Trọng Quân",
          overall: allPass ? "PASS" : "FAIL",
          metrics: metricRes,
          openCritical: critical,
          openHigh: high,
          otherFindings: lower,
          selfChecks: self,
          notes: Object.values(parts).flatMap((p) => p.notes || []),
        },
        null,
        2,
      ),
    );
  }
}
module.exports = Nfr3Reporter;
