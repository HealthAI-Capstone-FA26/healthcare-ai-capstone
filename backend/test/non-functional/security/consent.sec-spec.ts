import { BadRequestException, INestApplication, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as request from 'supertest';
import { seedConsentPolicies } from '../../../prisma/seeds/04-consent-policy.seed';
import { AiTrainingDataService } from '../../../src/modules/lab-test/ecg-ai-analysis/ai-training-data.service';
import { ConsentController } from '../../../src/modules/patient-flow/reception-intake/consent/consent.controller';
import { ConsentService } from '../../../src/modules/patient-flow/reception-intake/consent/consent.service';
import { EncounterService } from '../../../src/modules/patient-flow/reception-intake/encounter/encounter.service';
import { SRC_ROOT, uuid } from './helpers/inventory';
import { buildSeedOracle } from './helpers/oracle';
import { buildMatrixApp } from './helpers/matrix';
import { ResultCollector } from './helpers/results';

const rc = new ResultCollector('con');
const REPO = path.resolve(SRC_ROOT, '..');
const PATIENT = uuid(10);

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
  const ctx = { policies };
  const tx: any = {
    appointment: { findUnique: async () => ({ priority: 'normal' }) },
    encounter: { update: async ({ data }: any) => ({ encounterId: uuid(20), patientId: PATIENT, ...data }) },
    patient: { updateMany: async () => ({ count: 1 }) },
  };
  const prisma: any = {
    consents,
    patient: { findUnique: async ({ where }: any) => (where.patientId === PATIENT ? { patientId: where.patientId } : null) },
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
        status: 'arrived',
        chiefComplaint: { id: 'cc' },
        identityVerifications: [{ id: 'iv' }],
        patient: { identityVerified: true },
      }),
    },
    invoice: { findFirst: async () => ({ invoiceId: 'inv' }) },
    $transaction: async (cb: any) => cb(tx),
  };
  return { prisma, consents };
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

describe('NFR-3 / M4 Consent enforcement', () => {
  jest.setTimeout(120000);
  let policies: any[];
  let registrationWithoutConsent = false;
  let aiGate: 'PASS' | 'FAIL' | 'NOT IMPLEMENTED' = 'NOT IMPLEMENTED';
  const extra = { revokeOk: false, ipOk: false };

  beforeAll(async () => {
    policies = await runConsentSeed();
    const db = makeConsentPrisma(policies);
    const encounterService = new EncounterService(db.prisma, { enqueue: async () => ({ queueEntryId: 'q' }) } as any);
    await encounterService.completeRegistration(uuid(20), { userId: 'recep-1' } as any);
    registrationWithoutConsent = db.consents.length === 0;
  });
  afterAll(() => {
    rc.metric('M4', {
      registrationWithoutConsent,
      aiTrainingGate: aiGate,
      seededPolicyTypes: (policies ?? []).map((p) => p.policyType),
      ...extra,
    });
    rc.flush();
  });

  it('TC-NFR3-CON-01 completeRegistration does not require consent policies', () => {
    expect(registrationWithoutConsent).toBe(true);
    rc.detail(`registration succeeds without recording consent: ${registrationWithoutConsent}`);
  });

  it('TC-NFR3-CON-02 Revoke: giữ nguyên dòng, status=revoked, có revokedAt + lý do; revoke lần 2 → 400; revoked không tính active', async () => {
    const db = makeConsentPrisma(policies);
    const svc = new ConsentService(db.prisma);
    const pol = policies.find((p) => p.policyType === 'ai_model_training');
    const row = await svc.create({ patientId: PATIENT, policyId: pol.policyId, signatureType: 'checkbox_click', signatureDataUrl: 'data:sig' } as any, { userId: 'u' } as any, { ip: '1.2.3.4', headers: { 'user-agent': 'ua' } } as any);
    expect(await svc.hasActivePolicyConsent(PATIENT, 'ai_model_training')).toBe(true);
    const before = db.consents.length;
    const revoked = await svc.revoke(row.consentId, { revokeReason: 'Bệnh nhân rút lại đồng ý' } as any);
    expect(db.consents.length).toBe(before); // không xoá dòng
    expect(revoked).toMatchObject({ consentId: row.consentId, status: 'revoked', revokeReason: 'Bệnh nhân rút lại đồng ý' });
    expect(revoked.revokedAt).toBeInstanceOf(Date);
    expect(revoked).toMatchObject({ signatureDataUrl: 'data:sig', ipAddress: '1.2.3.4', patientId: PATIENT }); // lịch sử/bằng chứng còn nguyên
    await expect(svc.revoke(row.consentId, { revokeReason: 'again' } as any)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.revoke('missing-id', { revokeReason: 'x' } as any)).rejects.toBeInstanceOf(NotFoundException);
    expect(await svc.hasActivePolicyConsent(PATIENT, 'ai_model_training')).toBe(false);
    rc.detail(`revoke: row kept (${before} rows before/after); status=revoked; revokedAt set; evidence fields preserved; 2nd revoke → 400; unknown id → 404; hasActivePolicyConsent after revoke = false`);
    extra.revokeOk = true;
  });

  it('TC-NFR3-CON-03 ipAddress/deviceInfo/witnessedByUserId lấy từ request & user, KHÔNG từ body (service + HTTP thật)', async () => {
    const db = makeConsentPrisma(policies);
    const svc = new ConsentService(db.prisma);
    const pol = policies.find((p) => p.policyType === 'ai_assisted_analysis');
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

  it('TC-NFR3-CON-04 Danh mục policy: seed 04 chỉ chứa analyze và training', () => {
    const types = policies.map((p) => p.policyType);
    expect(types.sort()).toEqual(['ai_assisted_analysis', 'ai_model_training']);
    rc.detail(`seeded policy types: ${types.join(', ')}`);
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
        { patientId: 'pat-other-policy', status: 'active', policy: { policyType: 'ai_assisted_analysis' } },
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

  it('TC-NFR3-CON-06 luồng ECG AI có kiểm consent ai_assisted_analysis', () => {
    const dirs = ['modules/lab-test/ecg-ai-analysis', 'modules/lab-test/ecg-recording', 'modules/lab-test/ecg-stream'].map((d) => path.join(SRC_ROOT, d));
    let refs = 0;
    for (const d of dirs) for (const f of fs.readdirSync(d)) if (f.endsWith('.ts') && /consent/i.test(fs.readFileSync(path.join(d, f), 'utf8'))) refs++;
    rc.note(`Luồng ECG AI tham chiếu consent trong ${refs} tệp.`);
    expect(refs).toBeGreaterThan(0);
  });
});
