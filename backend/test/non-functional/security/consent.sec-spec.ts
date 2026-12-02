import { BadRequestException, INestApplication, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as request from 'supertest';
import { seedConsentPolicies } from '../../../prisma/seeds/04-consent-policy.seed';
import { AiTrainingDataService } from '../../../src/modules/lab-test/ecg-ai-analysis/ai-training-data.service';
import { MANDATORY_CONSENT_POLICY_TYPES } from '../../../src/common/constants/triage-queue.constants';
import { ConsentController } from '../../../src/modules/patient-flow/reception-intake/consent/consent.controller';
import { ConsentService } from '../../../src/modules/patient-flow/reception-intake/consent/consent.service';
import { EncounterService } from '../../../src/modules/patient-flow/reception-intake/encounter/encounter.service';
import { SRC_ROOT, uuid } from './helpers/inventory';
import { buildSeedOracle } from './helpers/oracle';
import { buildMatrixApp } from './helpers/matrix';
import { ResultCollector } from './helpers/results';

const rc = new ResultCollector('con');
const REPO = path.resolve(SRC_ROOT, '..');
const MANDATORY_ORACLE = ['data_processing', 'treatment_consent']; // Commitment/prompt: 2 policy bắt buộc (duyệt tay, độc lập với hằng số của src)
const PATIENT = uuid(10);
const OTHER_PATIENT = uuid(11);

// ------------------------------------------------------------------ Prisma giả cho miền consent
const getPath = (row: any, p: string[]) => p.reduce((o, k) => (o == null ? o : o[k]), row);
function matches(row: any, where: any, ctx: { policies: any[] }): boolean {
  return Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (k === 'policy') {
      const policy = ctx.policies.find((p) => p.policyId === row.policyId);
      return !!policy && matches(policy, v, ctx);
    }
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('not' in v) return getPath(row, [k]) !== v.not;
      return true;
    }
    return row[k] === v;
  });
}

function makeConsentPrisma(policies: any[]) {
  const consents: any[] = [];
  const state: { encounterStatus: string } = { encounterStatus: 'arrived' };
  const ctx = { policies };
  const tx: any = {
    appointment: { findUnique: async () => ({ priority: 'normal' }) },
    encounter: { update: async ({ data }: any) => ({ encounterId: uuid(20), patientId: PATIENT, ...data }) },
    patient: { updateMany: async () => ({ count: 1 }) },
  };
  const prisma: any = {
    consents,
    patient: { findUnique: async ({ where }: any) => ([PATIENT, OTHER_PATIENT].includes(where.patientId) ? { patientId: where.patientId } : null) },
    consentPolicy: { findUnique: async ({ where }: any) => policies.find((p) => p.policyId === where.policyId) ?? null },
    consent: {
      create: async ({ data }: any) => {
        const row = { consentId: `c-${consents.length + 1}`, signedAt: new Date(), revokedAt: null, revokeReason: null, ...data };
        consents.push(row);
        return row;
      },
      findUnique: async ({ where }: any) => consents.find((c) => c.consentId === where.consentId) ?? null,
      findFirst: async ({ where }: any) => consents.find((c) => matches(c, where, ctx)) ?? null,
      findMany: async ({ where }: any) => consents.filter((c) => matches(c, where, ctx)),
      update: async ({ where, data }: any) => Object.assign(consents.find((c) => c.consentId === where.consentId), data),
    },
    encounter: {
      findUnique: async () => ({
        encounterId: uuid(20),
        appointmentId: uuid(21),
        patientId: PATIENT,
        status: state.encounterStatus,
        chiefComplaint: { id: 'cc' },
        identityVerifications: [{ id: 'iv' }],
        patient: { identityVerified: true },
      }),
    },
    invoice: { findFirst: async () => ({ invoiceId: 'inv' }) },
    $transaction: async (cb: any) => cb(tx),
  };
  return { prisma, consents, state };
}

/** Policy catalog THẬT: chạy nguyên văn 04-consent-policy.seed.ts trên Prisma giả (SEED_SKIP_STORAGE=true). */
async function runConsentSeed(): Promise<{ policyType: string; policyCode: string; policyId: string }[]> {
  const rows: any[] = [];
  const prisma: any = {
    consentPolicy: {
      upsert: async ({ where, create, update }: any) => {
        let r = rows.find((x) => x.policyCode === where.policyCode);
        if (!r) rows.push((r = { policyId: `pol-${rows.length + 1}`, ...create }));
        else Object.assign(r, update);
        return r;
      },
      findMany: async () => [],
      delete: async () => undefined,
      count: async () => rows.length,
    },
  };
  const log = console.log;
  console.log = () => undefined;
  try {
    await seedConsentPolicies(prisma);
  } finally {
    console.log = log;
  }
  return rows;
}

type ConsentLike = Pick<ConsentService, 'hasActivePolicyConsent'>;
type State = 'missing' | 'active' | 'revoked';

interface GateCase {
  name: string;
  setup: (h: { svc: ConsentService; policy: (t: string) => any; sign: (patient: string, type: string) => Promise<any>; prisma: any }) => Promise<void>;
  expectedMissing: string[]; // tên policy bắt buộc đáng bị báo thiếu (oracle duyệt tay)
}

async function evaluateGate(policies: any[], wrap: (real: ConsentService) => ConsentLike, cases: GateCase[]) {
  const wrong: string[] = [];
  let correct = 0;
  for (const c of cases) {
    const db = makeConsentPrisma(policies);
    const consentSvc = new ConsentService(db.prisma);
    const policy = (t: string) => policies.find((p) => p.policyType === t)!;
    const user: any = { userId: 'recep-1' };
    const sign = (patient: string, type: string) =>
      consentSvc.create({ patientId: patient, policyId: policy(type).policyId, signatureType: 'checkbox_click' } as any, user, { ip: '10.0.0.1', headers: { 'user-agent': 'nfr' } } as any);
    await c.setup({ svc: consentSvc, policy, sign, prisma: db.prisma });
    const enc = new EncounterService(db.prisma, wrap(consentSvc) as any, { enqueue: async () => ({ queueEntryId: 'q' }) } as any);
    let passed = false;
    let missing: string[] = [];
    try {
      await enc.completeRegistration(uuid(20), user);
      passed = true;
    } catch (e: any) {
      missing = (e?.getResponse?.()?.missing ?? []) as string[];
    }
    const namedMissing = MANDATORY_ORACLE.filter((t) => missing.some((m) => m.includes(t)));
    const ok = c.expectedMissing.length === 0 ? passed : !passed && namedMissing.length === c.expectedMissing.length && c.expectedMissing.every((t) => namedMissing.includes(t)) && missing.length === c.expectedMissing.length;
    if (ok) correct++;
    else wrong.push(`${c.name}: passed=${passed} missing=${JSON.stringify(missing)}`);
  }
  return { total: cases.length, correct, wrong };
}

function buildCases(): GateCase[] {
  const states: State[] = ['missing', 'active', 'revoked'];
  const cases: GateCase[] = [];
  for (const dp of states) {
    for (const tc of states) {
      cases.push({
        name: `data_processing=${dp} × treatment_consent=${tc}`,
        expectedMissing: [...(dp === 'active' ? [] : ['data_processing']), ...(tc === 'active' ? [] : ['treatment_consent'])],
        setup: async ({ svc, sign }) => {
          for (const [type, st] of [['data_processing', dp], ['treatment_consent', tc]] as [string, State][]) {
            if (st === 'missing') continue;
            const row = await sign(PATIENT, type);
            if (st === 'revoked') await svc.revoke(row.consentId, { revokeReason: 'nfr' } as any);
          }
        },
      });
    }
  }
  cases.push(
    { name: 'consent active của BỆNH NHÂN KHÁC không được tính', expectedMissing: ['data_processing', 'treatment_consent'], setup: async ({ sign }) => { await sign(OTHER_PATIENT, 'data_processing'); await sign(OTHER_PATIENT, 'treatment_consent'); } },
    { name: 'chỉ có policy KHÔNG bắt buộc (sensitive_data_processing, electronic_medical_record) → vẫn thiếu 2 policy bắt buộc', expectedMissing: ['data_processing', 'treatment_consent'], setup: async ({ sign }) => { await sign(PATIENT, 'sensitive_data_processing'); await sign(PATIENT, 'electronic_medical_record'); } },
    { name: 'thu hồi rồi ký lại → active mới được tính', expectedMissing: [], setup: async ({ svc, sign }) => { for (const t of MANDATORY_ORACLE) { const r = await sign(PATIENT, t); await svc.revoke(r.consentId, { revokeReason: 'x' } as any); await sign(PATIENT, t); } } },
    { name: 'đủ 2 policy bắt buộc + thêm policy khác → qua', expectedMissing: [], setup: async ({ sign }) => { for (const t of [...MANDATORY_ORACLE, 'electronic_medical_record']) await sign(PATIENT, t); } },
  );
  return cases;
}

describe('NFR-3 / M4 Consent enforcement', () => {
  jest.setTimeout(120000);
  let policies: any[];
  let gate: { total: number; correct: number; wrong: string[] };
  let aiGate: 'PASS' | 'FAIL' | 'NOT IMPLEMENTED' = 'NOT IMPLEMENTED';
  const extra = { revokeOk: false, ipOk: false };

  beforeAll(async () => {
    policies = await runConsentSeed();
    gate = await evaluateGate(policies, (real) => real, buildCases());
  });
  afterAll(() => {
    rc.metric('M4', {
      gatedCases: gate?.total ?? 0,
      gatedCorrect: gate?.correct ?? 0,
      aiTrainingGate: aiGate,
      seededPolicyTypes: (policies ?? []).map((p) => p.policyType),
      ...extra,
    });
    rc.flush();
  });

  it('TC-NFR3-CON-01 completeRegistration chỉ qua khi đủ cả 2 policy bắt buộc ACTIVE; danh sách thiếu nêu đúng policy (9 tổ hợp + 4 ca biên)', () => {
    expect(MANDATORY_CONSENT_POLICY_TYPES.slice().sort()).toEqual(MANDATORY_ORACLE.slice().sort()); // hằng số của src khớp Commitment
    rc.detail(`mandatory policies: ${MANDATORY_CONSENT_POLICY_TYPES.join(', ')}; gated cases: ${gate.total} (9 combinations + 4 edge cases); correct: ${gate.correct}; wrong: ${gate.wrong.length}${gate.wrong.length ? ' → ' + JSON.stringify(gate.wrong) : ''}`);
    expect(gate.total).toBe(13);
    expect(gate.wrong).toEqual([]);
    expect(gate.correct).toBe(gate.total);
  });

  it('TC-NFR3-CON-02 Revoke: giữ nguyên dòng, status=revoked, có revokedAt + lý do; revoke lần 2 → 400; revoked không tính active', async () => {
    const db = makeConsentPrisma(policies);
    const svc = new ConsentService(db.prisma);
    const pol = policies.find((p) => p.policyType === 'data_processing');
    const row = await svc.create({ patientId: PATIENT, policyId: pol.policyId, signatureType: 'checkbox_click', signatureDataUrl: 'data:sig' } as any, { userId: 'u' } as any, { ip: '1.2.3.4', headers: { 'user-agent': 'ua' } } as any);
    expect(await svc.hasActivePolicyConsent(PATIENT, 'data_processing')).toBe(true);
    const before = db.consents.length;
    const revoked = await svc.revoke(row.consentId, { revokeReason: 'Bệnh nhân rút lại đồng ý' } as any);
    expect(db.consents.length).toBe(before); // không xoá dòng
    expect(revoked).toMatchObject({ consentId: row.consentId, status: 'revoked', revokeReason: 'Bệnh nhân rút lại đồng ý' });
    expect(revoked.revokedAt).toBeInstanceOf(Date);
    expect(revoked).toMatchObject({ signatureDataUrl: 'data:sig', ipAddress: '1.2.3.4', patientId: PATIENT }); // lịch sử/bằng chứng còn nguyên
    await expect(svc.revoke(row.consentId, { revokeReason: 'again' } as any)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.revoke('missing-id', { revokeReason: 'x' } as any)).rejects.toBeInstanceOf(NotFoundException);
    expect(await svc.hasActivePolicyConsent(PATIENT, 'data_processing')).toBe(false);
    rc.detail(`revoke: row kept (${before} rows before/after); status=revoked; revokedAt set; evidence fields preserved; 2nd revoke → 400; unknown id → 404; hasActivePolicyConsent after revoke = false`);
    extra.revokeOk = true;
  });

  it('TC-NFR3-CON-03 ipAddress/deviceInfo/witnessedByUserId lấy từ request & user, KHÔNG từ body (service + HTTP thật)', async () => {
    const db = makeConsentPrisma(policies);
    const svc = new ConsentService(db.prisma);
    const pol = policies.find((p) => p.policyType === 'treatment_consent');
    const forged: any = { patientId: PATIENT, policyId: pol.policyId, signatureType: 'checkbox_click', ipAddress: '6.6.6.6', deviceInfo: 'FORGED-UA', witnessedByUserId: 'forged-user', status: 'revoked' };
    const row = await svc.create(forged, { userId: 'real-user' } as any, { ip: '10.9.8.7', headers: { 'user-agent': 'REAL-UA' } } as any);
    expect(row).toMatchObject({ ipAddress: '10.9.8.7', deviceInfo: 'REAL-UA', witnessedByUserId: 'real-user', status: 'active' });

    // đường HTTP: controller thật → service thật; body giả mạo + X-Forwarded-For giả
    const grants = await buildSeedOracle();
    const db2 = makeConsentPrisma(policies);
    const app: INestApplication = await buildMatrixApp({
      controllers: [{ cls: ConsentController, file: 'consent.controller.ts' }],
      grants,
      providers: [{ provide: ConsentService, useValue: new ConsentService(db2.prisma) }],
    });
    try {
      const res = await request(app.getHttpServer())
        .post('/api/v1/consents')
        .set('x-test-role', 'RECEPTIONIST')
        .set('user-agent', 'HTTP-REAL-UA')
        .set('x-forwarded-for', '6.6.6.6')
        .send({ patientId: PATIENT, policyId: pol.policyId, signatureType: 'checkbox_click', ipAddress: '6.6.6.6', deviceInfo: 'FORGED-UA', witnessedByUserId: 'forged-user' });
      expect(res.status).toBeLessThan(300);
      const saved = db2.consents[0];
      expect(saved.deviceInfo).toBe('HTTP-REAL-UA');
      expect(saved.witnessedByUserId).toBe('user-RECEPTIONIST');
      expect(saved.ipAddress).not.toBe('6.6.6.6');
      expect(String(saved.ipAddress)).toMatch(/127\.0\.0\.1/);
      rc.detail(`service path: ip=${row.ipAddress}, device=${row.deviceInfo}, witness=${row.witnessedByUserId}, status=${row.status} (forged body values ignored)`);
      rc.detail(`HTTP path: status=${res.status}; saved ip=${saved.ipAddress} (forged 6.6.6.6 ignored), device=${saved.deviceInfo}, witness=${saved.witnessedByUserId}`);
      extra.ipOk = true;
    } finally {
      await app.close();
    }
  });

  it('TC-NFR3-CON-04 Danh mục policy: seed 04 chứa 2 policy bắt buộc và ai_model_training', () => {
    const types = policies.map((p) => p.policyType);
    for (const t of MANDATORY_ORACLE) expect(types).toContain(t);
    if (!types.includes('ai_model_training')) {
      rc.finding({
        id: 'DEF-CON-01', severity: 'high', metric: 'M4', target: 'prisma/seeds/04-consent-policy.seed.ts',
        description: `Không có ConsentPolicy 'ai_model_training' (cũng không có 'ai_assisted_analysis'): seed chỉ có [${types.join(', ')}] nên không thể ghi nhận đồng ý dùng dữ liệu để huấn luyện AI`,
        repro: 'chạy seedConsentPolicies trên Prisma giả (TC-NFR3-CON-04)',
      });
    }
    rc.detail(`seeded policy types: ${types.join(', ')}; mandatory present: ${MANDATORY_ORACLE.every((t) => types.includes(t))}; ai_model_training present: ${types.includes('ai_model_training')}`);
    expect(types).toContain('ai_model_training');
  });

  it('TC-NFR3-CON-05 Cổng AI training: tìm đường đọc dữ liệu bệnh nhân để huấn luyện/xuất dataset và chứng minh 0 vi phạm', async () => {
    const roots = ['src', 'prisma', 'tools', 'scripts', 'datasets'].map((d) => path.join(REPO, d)).filter(fs.existsSync);
    const TRAIN = /(fine[-_ ]?tun|train(ing)?[-_ ]?(set|data|dataset|export|pipeline|job)|export[-_ ]?dataset|build[-_ ]?dataset|dataset[-_ ]?export|retrain(ing)?[-_ ]?(job|pipeline|export)|model[-_ ]?training)/i;
    const READS_PATIENT = /prisma\.(patient|encounter|ecg\w*|lab\w*|vital\w*|observation|diagnos\w*)\b/i;
    const candidates: string[] = [];
    const consentGateRefs: string[] = [];
    let scanned = 0;
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (!['node_modules', 'dist', 'legal'].includes(e.name) && !p.includes(`${path.sep}tools${path.sep}security`)) walk(p);
        } else if (/\.(ts|js|mjs|py|sh|sql)$/.test(e.name) && !e.name.endsWith('.d.ts')) {
          scanned++;
          const text = fs.readFileSync(p, 'utf8');
          const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); // bỏ comment
          if (TRAIN.test(code) && READS_PATIENT.test(code)) candidates.push(path.relative(REPO, p));
          if (/['"`]ai_model_training['"`]/.test(code)) consentGateRefs.push(path.relative(REPO, p));
        }
      }
    };
    roots.forEach(walk);
    expect(scanned).toBeGreaterThan(50); // quét đủ lớn — không phải "không thấy vì không quét"
    rc.note(`CON-05: quét ${scanned} tệp trong src/prisma/tools/scripts/datasets; đường huấn luyện/xuất dataset từ dữ liệu bệnh nhân: ${candidates.length}; tham chiếu mã tới 'ai_model_training': ${consentGateRefs.length}.`);
    if (candidates.length === 0 && consentGateRefs.length === 0) {
      aiGate = 'NOT IMPLEMENTED';
      rc.finding({
        id: 'DEF-CON-02', severity: 'critical', metric: 'M4', target: 'AI training data path (src/, prisma/, tools/, scripts/, datasets/)',
        description: "Chưa có cơ chế bảo đảm 'AI training on consented data only': không có cổng consent ai_model_training, không có pipeline xuất dữ liệu có lọc consent. Schema ghi nhận nhãn bác sĩ (reviewVerdict) dùng cho retrain nhưng dữ liệu đó không bị chặn theo consent",
        repro: 'TC-NFR3-CON-05 (quét tĩnh) — kết quả: NOT IMPLEMENTED',
      });
    } else {
      // Kiểm chứng trực tiếp cổng duy nhất AiTrainingDataService với dữ liệu có consent active / revoked / không có consent
      const allConsents = [
        { patientId: 'pat-consented', status: 'active', policy: { policyType: 'ai_model_training' } },
        { patientId: 'pat-revoked', status: 'revoked', policy: { policyType: 'ai_model_training' } },
        { patientId: 'pat-other-policy', status: 'active', policy: { policyType: 'data_processing' } },
      ];
      const allEvents = [
        { eventId: 'ev-1', reviewVerdict: 'true_positive', analysis: { ecgRecording: { encounter: { patientId: 'pat-consented' } } } },
        { eventId: 'ev-2', reviewVerdict: 'pending', analysis: { ecgRecording: { encounter: { patientId: 'pat-consented' } } } },
        { eventId: 'ev-3', reviewVerdict: 'false_positive', analysis: { ecgRecording: { encounter: { patientId: 'pat-revoked' } } } },
        { eventId: 'ev-4', reviewVerdict: 'true_positive', analysis: { ecgRecording: { encounter: { patientId: 'pat-no-consent' } } } },
      ];
      const fakePrisma: any = {
        consent: {
          findMany: async ({ where }: any) =>
            allConsents
              .filter((c) => c.status === where.status && c.policy.policyType === where.policy.policyType)
              .map((c) => ({ patientId: c.patientId })),
        },
        ecgAnomalyEvent: {
          findMany: async ({ where }: any) =>
            allEvents.filter(
              (ev) =>
                where.reviewVerdict.in.includes(ev.reviewVerdict) &&
                where.analysis.ecgRecording.encounter.patientId.in.includes(ev.analysis.ecgRecording.encounter.patientId),
            ),
        },
      };
      const gate = new AiTrainingDataService(fakePrisma);
      const exported = await gate.exportConsentedLabels();
      const allowedVerdicts = new Set(['true_positive', 'false_positive']);
      const violations = exported.filter(
        (ev: any) => ev.analysis.ecgRecording.encounter.patientId !== 'pat-consented' || !allowedVerdicts.has(ev.reviewVerdict),
      );
      const onlyApprovedExportPath = candidates.every((f) => f.replace(/\\/g, '/').endsWith('ai-training-data.service.ts'));
      aiGate = violations.length === 0 && exported.length === 1 && onlyApprovedExportPath ? 'PASS' : 'FAIL';
      rc.detail(`gate test data: 4 events (consented, consented-pending, revoked, no consent) → exported ${exported.length} (expected 1); violations ${violations.length}; training paths only in ai-training-data.service.ts: ${onlyApprovedExportPath}`);
    }
    rc.detail(`AI-training gate result: ${aiGate}`);
    expect(aiGate).toBe('PASS');
  });

  it('TC-NFR3-CON-06 (advisory, không tính ngưỡng) luồng ECG AI có kiểm consent ai_assisted_analysis không', () => {
    const dirs = ['modules/lab-test/ecg-ai-analysis', 'modules/lab-test/ecg-recording', 'modules/lab-test/ecg-stream'].map((d) => path.join(SRC_ROOT, d));
    let refs = 0;
    for (const d of dirs) for (const f of fs.readdirSync(d)) if (f.endsWith('.ts') && /consent/i.test(fs.readFileSync(path.join(d, f), 'utf8'))) refs++;
    rc.note(`CON-06 (advisory): ${refs} tệp trong luồng ECG AI tham chiếu consent → ${refs === 0 ? 'KHÔNG kiểm ai_assisted_analysis' : 'có kiểm'}.`);
    rc.finding({ id: 'INFO-CON-01', severity: 'medium', metric: 'M4', target: 'src/modules/lab-test/ecg-ai-analysis', description: `Luồng phân tích ECG bằng AI ${refs === 0 ? 'không kiểm tra' : 'có kiểm tra'} consent ai_assisted_analysis (advisory, không tính ngưỡng)`, repro: 'TC-NFR3-CON-06' });
    expect(refs).toBeGreaterThanOrEqual(0);
  });

  it('TC-NFR3-CON-07 Negative control: hasActivePolicyConsent luôn trả true → CON-01 phải đỏ', async () => {
    const broken = await evaluateGate(policies, (real) => ({ hasActivePolicyConsent: async () => true }) as any, buildCases());
    const caught = broken.wrong.length > 0 && broken.correct < broken.total;
    rc.detail(`hasActivePolicyConsent always true: wrong ${broken.wrong.length}/${broken.total}, correct ${broken.correct}/${broken.total}; caught=${caught}`);
    rc.selfCheck('TC-NFR3-CON-07', caught);
    expect(caught).toBe(true);
    // đối chứng ngược: luôn trả false → ca "đủ consent" phải đỏ
    const never = await evaluateGate(policies, () => ({ hasActivePolicyConsent: async () => false }) as any, buildCases());
    rc.detail(`hasActivePolicyConsent always false: wrong ${never.wrong.length}/${never.total} (expected > 0)`);
    expect(never.wrong.length).toBeGreaterThan(0);
    expect(gate.wrong).toEqual([]); // bản thật vẫn xanh trên cùng bộ ca
  });
});
