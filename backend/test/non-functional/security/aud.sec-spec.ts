import { INestApplication, UnauthorizedException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as request from 'supertest';
import { AuditLogController } from '../../../src/modules/platform/audit-log/audit-log.controller';
import { AuditLogService } from '../../../src/modules/platform/audit-log/audit-log.service';
import { AUDITED_READ_RESOURCES } from '../../../src/modules/platform/audit-log/audit-log.constants';
import { LoginService } from '../../../src/modules/identity-access/auth/login/login.service';
import { buildInventory, concretePath, EndpointInfo, SRC_ROOT, uuid } from './helpers/inventory';
import { buildSeedOracle, oracleAllowsPermission, PRINCIPALS, Principal } from './helpers/oracle';
import { buildMatrixApp, Cell, expectedFor, runMatrix } from './helpers/matrix';
import {
  expectedAction,
  expectedOutcome,
  expectedPatientId,
  isPhiEndpoint,
  makeAuditPrisma,
  OCCURRED_AT_DEFAULT_NOW,
  PHI_EXTRA,
  PHI_NEEDS_OWNER_CONFIRMATION,
  PHI_RESOURCES,
  trackAudit,
} from './helpers/audit-harness';
import { ResultCollector } from './helpers/results';

const rc = new ResultCollector('aud');
const REQUIRED = ['actorUserId', 'actorRole', 'action', 'resourceType', 'outcome', 'ipAddress', 'requestId', 'occurredAt'] as const;
const NON_HTTP_ACTORS = 3;

interface Rec {
  cell: Cell;
  ep: EndpointInfo;
  requestId: string | undefined;
  newRows: any[];
}

/** Đánh giá độ phủ audit cho các ô ĐƯỢC PHÉP trên endpoint PHI: đúng 1 dòng, đủ field, đúng giá trị. */
function evaluateCoverage(recs: Rec[]) {
  const byEp = new Map<string, { ok: boolean; problems: string[]; rows: number[] }>();
  for (const r of recs) {
    if (r.cell.expected !== 'allow' || r.cell.status === 401 || r.cell.status === 403) continue;
    const e = byEp.get(r.ep.id) ?? { ok: true, problems: [], rows: [] };
    e.rows.push(r.newRows.length);
    // Endpoint không có JwtAuthGuard thì passport không gắn req.user → audit chỉ có thể ghi 'anonymous' dù client gửi token.
    const principal: Principal = r.ep.hasJwtGuard ? r.cell.principal : 'anonymous';
    if (r.newRows.length !== 1) {
      e.ok = false;
      e.problems.push(`${principal}: ${r.newRows.length} dòng audit (cần đúng 1)`);
    } else {
      const row = r.newRows[0];
      // anonymous không có user id theo thiết kế (actorType='system'); mọi field còn lại vẫn bắt buộc
      const missing = REQUIRED.filter((f) => !(f === 'actorUserId' && principal === 'anonymous') && (row[f] === undefined || row[f] === null || row[f] === ''));
      const wrong: string[] = [];
      if (principal !== 'anonymous' && row.actorUserId !== `user-${principal}`) wrong.push(`actorUserId=${row.actorUserId}`);
      const wantRole = principal === 'anonymous' ? 'anonymous' : principal;
      if (row.actorRole !== wantRole) wrong.push(`actorRole=${row.actorRole}`);
      if (row.action !== expectedAction(r.ep)) wrong.push(`action=${row.action} (kỳ vọng ${expectedAction(r.ep)})`);
      if (row.resourceType !== r.ep.path.replace('/api/v1/', '').split('/')[0]) wrong.push(`resourceType=${row.resourceType}`);
      if (row.outcome !== expectedOutcome(r.cell.status)) wrong.push(`outcome=${row.outcome}`);
      if (r.requestId && row.requestId !== r.requestId) wrong.push('requestId≠x-request-id');
      const wantPatient = expectedPatientId(r.ep);
      if (wantPatient && row.patientId !== wantPatient) wrong.push(`patientId=${row.patientId}`);
      if (missing.length || wrong.length) {
        e.ok = false;
        e.problems.push(`${principal}: ${[...(missing.length ? [`thiếu ${missing.join('/')}`] : []), ...wrong].join('; ')}`);
      }
    }
    byEp.set(r.ep.id, e);
  }
  return byEp;
}

describe('NFR-3 / M3 Audit logging', () => {
  jest.setTimeout(300000);
  let inv: ReturnType<typeof buildInventory>;
  let grants: Map<string, string[]>;
  let app: INestApplication;
  let prisma: ReturnType<typeof makeAuditPrisma>;
  let track: ReturnType<typeof trackAudit>;
  const recs: Rec[] = [];
  let phi: EndpointInfo[] = [];
  let coverage: ReturnType<typeof evaluateCoverage>;
  let denied = { total: 0, logged: 0, phiTotal: 0, phiLogged: 0, unlogged: new Map<string, string[]>() };
  let leaks = 0;
  let nonHttp: { actor: string; audited: boolean; evidence: string }[] = [];
  let spoof = false;

  /** Role đầu tiên (theo seed thật) được phép gọi TẤT CẢ endpoint đã cho — không giả định ADMIN có quyền nghiệp vụ. */
  const allowedRole = (eps: EndpointInfo[]): Principal => {
    const role = PRINCIPALS.find((p) => p !== 'anonymous' && eps.every((e) => e.permissions.every((perm) => oracleAllowsPermission(grants.get(p) ?? [], perm))));
    if (!role) throw new Error(`Không có role nào trong seed được phép gọi: ${eps.map((e) => e.id).join(', ')}`);
    return role;
  };

  const hooks = () => ({
    before: () => {
      track.markRequest();
      (hooks as any).len = prisma.rows.length;
    },
    after: async (cell: Cell, ep: EndpointInfo, res: any) => {
      await track.settle();
      recs.push({ cell, ep, requestId: res.headers['x-request-id'], newRows: prisma.rows.slice((hooks as any).len) });
    },
  });

  beforeAll(async () => {
    inv = buildInventory();
    grants = await buildSeedOracle();
    phi = inv.endpoints.filter(isPhiEndpoint);
    prisma = makeAuditPrisma();
    app = await buildMatrixApp({ controllers: inv.controllers, grants, audit: { prisma, enabled: true } });
    track = trackAudit(app);
    await app.init();
    await runMatrix(app, inv.endpoints, grants, hooks());

    coverage = evaluateCoverage(recs.filter((r) => isPhiEndpoint(r.ep)));
    for (const r of recs) {
      if (r.cell.status !== 401 && r.cell.status !== 403) continue;
      denied.total++;
      const wantRole = r.cell.principal === 'anonymous' ? 'anonymous' : r.cell.principal;
      const ok = r.newRows.length === 1 && r.newRows[0].outcome === 'denied' && r.newRows[0].actorRole === wantRole;
      if (ok) denied.logged++;
      else denied.unlogged.set(r.ep.id, [...(denied.unlogged.get(r.ep.id) ?? []), r.cell.principal]);
      if (isPhiEndpoint(r.ep)) {
        denied.phiTotal++;
        if (ok) denied.phiLogged++;
      }
    }

    // ---- findings suy ra từ dữ liệu đo
    let n = 1;
    for (const [id, e] of coverage) {
      if (e.ok) continue;
      const zero = e.rows.every((x) => x === 0);
      const needsConfirm = PHI_NEEDS_OWNER_CONFIRMATION.includes(id);
      rc.finding({
        id: `DEF-AUD-${String(n++).padStart(2, '0')}`,
        severity: zero ? (needsConfirm ? 'high' : 'critical') : 'high',
        metric: 'M3',
        target: id,
        description: zero ? `Hành động/truy cập PHI KHÔNG có dòng audit${needsConfirm ? ' (phân loại PHI cần owner xác nhận)' : ''}` : `Sai field/giá trị audit: ${e.problems.slice(0, 3).join(' | ')}`,
        repro: `npm run test:nfr:security -- aud   (TC-NFR3-AUD-02, ${id})`,
      });
    }
    if (denied.unlogged.size) {
      const sample = [...denied.unlogged.keys()].slice(0, 6).join(', ');
      rc.finding({
        id: `DEF-AUD-${String(n++).padStart(2, '0')}`,
        severity: 'high',
        metric: 'M3',
        target: `${denied.unlogged.size} endpoint (GET không thuộc AUDITED_READ_RESOURCES)`,
        description: `Request bị 401/403 không có dòng audit: ${denied.total - denied.logged}/${denied.total} ô (middleware bỏ qua GET ngoài whitelist, gồm /pki, /admin, /notifications, /statistics...). Ví dụ: ${sample}`,
        repro: 'TC-NFR3-AUD-03',
      });
    }
  });

  afterAll(async () => {
    await app?.close();
    const okCount = [...(coverage?.values() ?? [])].filter((e) => e.ok).length;
    rc.metric('M3', {
      phiEndpoints: phi.length,
      phiAudited: okCount,
      deniedTotal: denied.total,
      deniedLogged: denied.logged,
      deniedPhiTotal: denied.phiTotal,
      deniedPhiLogged: denied.phiLogged,
      sensitiveLeaks: leaks,
      nonHttpActors: NON_HTTP_ACTORS,
      nonHttpAudited: nonHttp.filter((a) => a.audited).length,
      nonHttpDetail: nonHttp,
      ipSpoofable: spoof,
    });
    rc.flush();
  });

  it('TC-NFR3-AUD-01 Phân loại PHI duyệt tay: tập không rỗng, mọi endpoint nằm trong inventory; ghi nhận chênh lệch với AUDITED_READ_RESOURCES', () => {
    rc.detail(`PHI endpoints: ${phi.length} (GET ${phi.filter((e) => e.method === 'GET').length}, non-GET ${phi.filter((e) => e.method !== 'GET').length}); resource families: ${PHI_RESOURCES.length}; extra endpoints: ${PHI_EXTRA.length}`);
    expect(phi.length).toBeGreaterThan(0);
    for (const x of PHI_EXTRA) expect(inv.endpoints.map((e) => e.id)).toContain(x);
    const readPhiRes = new Set(phi.filter((e) => e.method === 'GET').map((e) => e.path.replace('/api/v1/', '').split('/')[0]));
    const notWhitelisted = [...readPhiRes].filter((r) => !AUDITED_READ_RESOURCES.has(r));
    rc.note(`AUD-01: ${phi.length} endpoint PHI (họ resource: ${PHI_RESOURCES.length} + ${PHI_EXTRA.length} endpoint bổ sung; cần owner xác nhận). Resource GET-PHI ngoài AUDITED_READ_RESOURCES: ${notWhitelisted.join(', ') || '(none)'}.`);
    expect(phi.filter((e) => e.method !== 'GET').length).toBeGreaterThan(0);
  });

  it('TC-NFR3-AUD-02 Độ phủ: 100% endpoint PHI sinh đúng 1 dòng audit đủ field & đúng giá trị (mọi role được phép)', () => {
    const bad = [...coverage].filter(([, e]) => !e.ok).map(([id, e]) => `${id} → ${e.problems[0]}`);
    rc.detail(`PHI endpoints: ${phi.length}; measured: ${coverage.size}; audited correctly (exactly 1 row, all fields/values): ${coverage.size - bad.length}; failures: ${bad.length}`);
    if (bad.length) rc.detail(`failing endpoints: ${bad.slice(0, 20).join(' ; ')}`);
    expect(coverage.size).toBeGreaterThanOrEqual(phi.length - 0); // mọi endpoint PHI phải có ≥1 ô được phép để đo
    expect(bad).toEqual([]);
  });

  it('TC-NFR3-AUD-02b occurredAt do DB sinh (@default(now())) và schema khai báo đúng', () => {
    rc.detail(`schema declares occurredAt @default(now()): ${OCCURRED_AT_DEFAULT_NOW}`);
    expect(OCCURRED_AT_DEFAULT_NOW).toBe(true);
  });

  it('TC-NFR3-AUD-03 Bị từ chối: 100% request 401/403 có dòng audit outcome=denied (kể cả anonymous)', () => {
    rc.detail(`denied (401/403) requests: ${denied.total}, logged outcome=denied: ${denied.logged}; PHI-only: ${denied.phiLogged}/${denied.phiTotal}; unlogged endpoints: ${denied.unlogged.size}`);
    expect(denied.total).toBeGreaterThan(0);
    const bad = [...denied.unlogged].map(([ep, who]) => `${ep} [${who.length} ô]`);
    expect(denied.phiTotal).toBeGreaterThan(0);
    expect(denied.phiLogged).toBe(denied.phiTotal); // riêng PHI
    expect(bad).toEqual([]); // toàn bộ
  });

  describe('TC-NFR3-AUD-03b Đăng nhập', () => {
    it('login thất bại ghi login_failed (denied), thành công ghi login', async () => {
      const lp = makeAuditPrisma();
      const authCtl = inv.controllers.filter((c) => /auth\.controller/.test(c.file));
      const fakeLogin = {
        login: async (dto: any) => {
          if (dto?.password === 'good-password') return { accessToken: 'x' };
          throw new UnauthorizedException('bad creds');
        },
      };
      const a = await buildMatrixApp({ controllers: authCtl, grants, audit: { prisma: lp, enabled: true }, providers: [{ provide: LoginService, useValue: fakeLogin }] });
      const t = trackAudit(a);
      try {
        t.markRequest();
        const bad = await request(a.getHttpServer()).post('/api/v1/auth/login').send({ email: 'a@b.c', password: 'wrong' });
        await t.settle();
        t.markRequest();
        const good = await request(a.getHttpServer()).post('/api/v1/auth/login').send({ email: 'a@b.c', password: 'good-password' });
        await t.settle();
        rc.detail(`wrong password → HTTP ${bad.status}; correct password → HTTP ${good.status}; audit rows: ${JSON.stringify(lp.rows.map((r: any) => [r.action, r.outcome, r.actorRole]))}`);
        expect(bad.status).toBe(401);
        expect(good.status).toBeLessThan(400);
        expect(lp.rows.map((r: any) => [r.action, r.outcome, r.actorRole])).toEqual([
          ['login_failed', 'denied', 'anonymous'],
          ['login', 'success', 'anonymous'],
        ]);
      } finally {
        await a.close();
      }
    });
  });

  it('TC-NFR3-AUD-04 Rò rỉ: canary trong body/query/header không xuất hiện trong bất kỳ dòng audit nào', async () => {
    const lp = makeAuditPrisma();
    const a = await buildMatrixApp({ controllers: inv.controllers, grants, audit: { prisma: lp, enabled: true } });
    const t = trackAudit(a);
    try {
      const canaries = ['CANARY_PASSWORD_9f2a', 'CANARY_OTP_7c1b', 'CANARY_TOKEN_3d8e', 'CANARY_SIGNATURE_5a6f', 'CANARY_NOTE_VALUE_1e4c', 'CANARY_BEARER_8b2d', 'CANARY_COOKIE_4f7a'];
      const body = {
        password: canaries[0], newPassword: canaries[0], otp: canaries[1], accessToken: canaries[2], refreshToken: canaries[2],
        signatureDataUrl: `data:image/png;base64,${canaries[3]}`, privateKey: canaries[3], note: canaries[4], patientId: uuid(5), email: 'x@y.z',
      };
      const calls: [string, string][] = [
        ['post', '/api/v1/auth/login'], ['post', '/api/v1/consents'], ['patch', `/api/v1/patients/${uuid(1)}`],
        ['post', '/api/v1/prescriptions'], ['get', `/api/v1/patients?token=${canaries[2]}&otp=${canaries[1]}&search=${canaries[4]}&patientId=${uuid(5)}`],
      ];
      for (const [m, u] of calls) {
        t.markRequest();
        await (request(a.getHttpServer()) as any)[m](u).set('x-test-role', 'ADMIN').set('Authorization', `Bearer ${canaries[5]}`).set('Cookie', `sid=${canaries[6]}`).send(m === 'get' ? undefined : body);
        await t.settle();
      }
      const dump = JSON.stringify(lp.rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      expect(lp.rows.length).toBeGreaterThanOrEqual(calls.length - 1);
      const found = canaries.filter((c) => dump.includes(c));
      leaks = found.length;
      // tên field nhạy cảm cũng không được liệt kê
      const fieldNames: string[] = lp.rows.flatMap((r: any) => r.changes?.fields ?? []);
      const sensitiveNames = fieldNames.filter((f) => /pass|secret|token|otp|signature|private|authorization/i.test(f));
      leaks += sensitiveNames.length;
      rc.detail(`requests sent: ${calls.length}; canaries: ${canaries.length}; audit rows written: ${lp.rows.length}; canary leaks: ${found.length}${found.length ? ' → ' + found.join(', ') : ''}; sensitive field names listed: ${sensitiveNames.length}${sensitiveNames.length ? ' → ' + sensitiveNames.join(', ') : ''}`);
      expect({ found, sensitiveNames }).toEqual({ found: [], sensitiveNames: [] });
    } finally {
      await a.close();
    }
  });

  it('TC-NFR3-AUD-05 Độ bền: lỗi ghi audit / tra cứu role KHÔNG làm hỏng response', async () => {
    const target = inv.endpoints.find((e) => e.id === `POST /api/v1/patients`)!;
    const read = inv.endpoints.find((e) => e.id === `GET /api/v1/patients/:id`)!;
    const role = allowedRole([target, read]);
    rc.detail(`role dùng để gọi (được seed cấp quyền cho POST /patients + GET /patients/:id): ${role}`);
    const statusWith = async (opts: any) => {
      const lp = makeAuditPrisma(opts);
      const a = await buildMatrixApp({ controllers: inv.controllers.filter((c) => /patient\.controller/.test(c.file)), grants, audit: { prisma: lp, enabled: true } });
      const t = trackAudit(a);
      try {
        const out: number[] = [];
        for (const ep of [target, read]) {
          t.markRequest();
          const r = await (request(a.getHttpServer()) as any)[ep.method.toLowerCase()](concretePath(ep.path)).set('x-test-role', role).send({});
          await t.settle();
          out.push(r.status);
        }
        return out;
      } finally {
        await a.close();
      }
    };
    const healthy = await statusWith({});
    rc.detail(`healthy audit: POST/GET statuses = [${healthy.join(', ')}]`);
    expect(healthy.every((s) => s < 400)).toBe(true);
    const failCreate = await statusWith({ failCreate: true });
    rc.detail(`audit write fails: statuses = [${failCreate.join(', ')}] (expected same as healthy)`);
    expect(failCreate).toEqual(healthy);
    const failLookup = await statusWith({ failUserLookup: true });
    rc.detail(`role lookup fails: statuses = [${failLookup.join(', ')}] (expected same as healthy)`);
    expect(failLookup).toEqual(healthy);
  });

  it('TC-NFR3-AUD-06 Append-only: AuditLogController chỉ có GET và chỉ ADMIN; ghi nhận bảo vệ mức DB', () => {
    const eps = inv.endpoints.filter((e) => e.controller === AuditLogController.name);
    rc.detail(`AuditLogController endpoints: ${eps.length} (${eps.map((e) => e.id).join(', ')}); non-GET: ${eps.filter((e) => e.method !== 'GET').length}`);
    expect(eps.length).toBeGreaterThan(0);
    expect(eps.filter((e) => e.method !== 'GET')).toEqual([]);
    for (const r of recs.filter((x) => x.ep.controller === AuditLogController.name)) {
      const allowed = r.cell.status !== 401 && r.cell.status !== 403;
      expect({ p: r.cell.principal, allowed }).toEqual({ p: r.cell.principal, allowed: r.cell.principal === 'ADMIN' });
    }
    // mức DB (chỉ ghi nhận): migration có trigger/rule/revoke chặn UPDATE/DELETE audit_logs không?
    const migDir = path.resolve(SRC_ROOT, '../prisma/migrations');
    const sql = fs.readdirSync(migDir).map((d) => path.join(migDir, d, 'migration.sql')).filter(fs.existsSync).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    const dbProtected = /audit_logs/i.test(sql) && /(CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|RULE)|REVOKE\s+(UPDATE|DELETE))/i.test(sql);
    rc.note(`AUD-06: bảo vệ append-only mức DB (trigger/rule/revoke) trong migrations: ${dbProtected ? 'CÓ' : 'KHÔNG'}.`);
    if (!dbProtected) {
      rc.finding({
        id: 'INFO-AUD-01', severity: 'medium', metric: 'M3', target: 'prisma/schema.prisma (audit_logs)',
        description: 'Bảng audit_logs "append-only" chỉ bằng comment; không có trigger/rule/REVOKE UPDATE|DELETE trong migrations (chỉ ghi nhận, không ảnh hưởng ngưỡng)',
        repro: 'TC-NFR3-AUD-06',
      });
    }
  });

  it('TC-NFR3-AUD-07 Phi-HTTP: AI phân tích ECG, cron, socket phải gọi AuditLogService.record()', async () => {
    const auditRefs = (() => {
      const hits: string[] = [];
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name.endsWith('.ts') && !p.includes(`${path.sep}audit-log${path.sep}`) && /AuditLogService/.test(fs.readFileSync(p, 'utf8'))) hits.push(path.relative(SRC_ROOT, p));
        }
      };
      walk(SRC_ROOT);
      return hits;
    })();
    // Đo CẤU TRÚC (không chạy tác nhân): (1) AuditLogService có được inject vào tác nhân không; (2) có file nào ngoài module audit-log
    // tham chiếu AuditLogService (tức có nơi gọi record()) không. Cả hai cùng đúng mới tính là "được audit".
    const actors = [
      { actor: 'ai_service (ECG analysis)', cls: () => require('../../../src/modules/lab-test/ecg-ai-analysis/ecg-analysis.service').EcgAnalysisService },
      { actor: 'cron (cleanup draft patients)', cls: () => require('../../../src/common/cron/cleanup-draft-patients.cron').CleanupDraftPatientsCron },
      { actor: 'socket (lab alert gateway)', cls: () => require('../../../src/modules/lab-test/lab-anomaly/lab-alert.gateway').LabAlertGateway },
    ];
    nonHttp = actors.map(({ actor, cls }) => {
      const C = cls();
      const params: any[] = Reflect.getMetadata('design:paramtypes', C) ?? [];
      const wired = params.includes(AuditLogService);
      return { actor, audited: wired && auditRefs.length > 0, evidence: `AuditLogService được inject: ${wired}; file ngoài module audit-log tham chiếu AuditLogService: ${auditRefs.length}` };
    });
    nonHttp.forEach((a) => rc.detail(`${a.actor}: audited=${a.audited}; ${a.evidence}`));
    expect(actors.length).toBe(NON_HTTP_ACTORS);
    let n = 1;
    for (const a of nonHttp.filter((x) => !x.audited)) {
      rc.finding({
        id: `DEF-AUD-NH-${String(n++).padStart(2, '0')}`, severity: 'high', metric: 'M3', target: a.actor,
        description: `Tác nhân phi-HTTP không được audit: ${a.evidence}`, repro: 'TC-NFR3-AUD-07',
      });
    }
    expect(nonHttp.filter((a) => !a.audited).map((a) => a.actor)).toEqual([]);
  });

  it('TC-NFR3-AUD-09 IP audit không bị giả mạo bằng header X-Forwarded-For khi không cấu hình trust proxy', async () => {
    const lp = makeAuditPrisma();
    const ctl = inv.controllers.filter((c) => /patient\.controller/.test(c.file));
    const a = await buildMatrixApp({ controllers: ctl, grants, audit: { prisma: lp, enabled: true } });
    const t = trackAudit(a);
    try {
      const role = allowedRole(inv.endpoints.filter((e) => e.id === 'GET /api/v1/patients/:id'));
      rc.detail(`role dùng để gọi GET /api/v1/patients/:id: ${role}`);
      t.markRequest();
      await request(a.getHttpServer()).get(`/api/v1/patients/${uuid(1)}`).set('x-test-role', role).set('x-forwarded-for', '6.6.6.6');
      await t.settle();
      spoof = lp.rows[0]?.ipAddress === '6.6.6.6';
      if (spoof) {
        rc.finding({
          id: 'DEF-AUD-IP-01', severity: 'high', metric: 'M3', target: 'src/modules/platform/audit-log/audit-log.service.ts (clientIp) / src/main.ts',
          description: 'ipAddress trong audit lấy từ X-Forwarded-For do client tự gửi; main.ts không đặt `trust proxy` nên kẻ truy cập giả IP nguồn trong nhật ký',
          repro: 'GET /api/v1/patients/:id với header X-Forwarded-For: 6.6.6.6 → audit_logs.ip_address = 6.6.6.6 (TC-NFR3-AUD-09)',
        });
      }
      rc.detail(`request header X-Forwarded-For=6.6.6.6 → audit ip_address=${lp.rows[0]?.ipAddress}; spoofed=${spoof} (expected false)`);
      expect(spoof).toBe(false);
    } finally {
      await a.close();
    }
  });

  it('TC-NFR3-AUD-08 Negative control: tắt middleware → độ phủ AUD-02 phải đỏ', async () => {
    const lp = makeAuditPrisma();
    const sample = phi.slice(0, 15);
    const a = await buildMatrixApp({ controllers: inv.controllers, grants, audit: { prisma: lp, enabled: false } });
    const t = trackAudit(a);
    const off: Rec[] = [];
    let len = 0;
    try {
      await runMatrix(a, sample, grants, {
        before: () => { len = lp.rows.length; },
        after: async (cell, ep, res) => { off.push({ cell, ep, requestId: res.headers['x-request-id'], newRows: lp.rows.slice(len) }); },
      });
      const cov = evaluateCoverage(off);
      const audited = [...cov.values()].filter((e) => e.ok).length;
      const caught = cov.size > 0 && audited === 0;
      rc.detail(`audit middleware OFF: sampled endpoints ${sample.length}; measured ${cov.size}; audited ${audited} (expected 0); caught=${caught}`);
      rc.selfCheck('TC-NFR3-AUD-08', caught);
      expect(caught).toBe(true);
      // đối chứng dương: cùng bộ đánh giá trên app có middleware vẫn đo được endpoint đạt
      expect([...coverage.values()].some((e) => e.ok)).toBe(true);
      void t;
    } finally {
      await a.close();
    }
  });
});
