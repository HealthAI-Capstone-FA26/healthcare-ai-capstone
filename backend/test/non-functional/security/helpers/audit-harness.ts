import * as fs from 'fs';
import * as path from 'path';
import { INestApplication } from '@nestjs/common';
import { AuditLogService } from '../../../../src/modules/platform/audit-log/audit-log.service';
import { EndpointInfo, SRC_ROOT, uuid } from './inventory';

/** Phân loại PHI DUYỆT TAY (độc lập với AUDITED_READ_RESOURCES). CẦN OWNER XÁC NHẬN. */
export const PHI_RESOURCES: readonly string[] = [
  'patients', 'appointments', 'encounters', 'doctor-examination', 'post-test-consultation',
  'lab-tasks', 'lab-results', 'lab-attachments', 'ecg-recordings', 'ecg-analyses', 'ecg-anomaly-events',
  'result-alerts', 'vital-sessions', 'prescriptions', 'invoices', 'payments', 'consents',
  'queue-tickets', 'triage-queue', 'allergies', 'medical-history', 'users',
];
/** Endpoint PHI không nằm trong họ resource ở trên (PDF kết quả bệnh nhân qua link; nội dung thông báo). */
export const PHI_EXTRA: readonly string[] = ['GET /api/v1/zalo-bot/pdf/:token', 'GET /api/v1/notifications'];
/** Phân loại còn tranh cãi → nếu thiếu audit chỉ tính high (không critical) cho tới khi owner xác nhận. */
export const PHI_NEEDS_OWNER_CONFIRMATION: readonly string[] = ['GET /api/v1/notifications'];

const seg0 = (p: string) => p.replace('/api/v1/', '').split('/')[0];
export const isPhiEndpoint = (e: EndpointInfo) => PHI_RESOURCES.includes(seg0(e.path)) || PHI_EXTRA.includes(e.id);

/** Oracle action DUYỆT TAY theo ngữ nghĩa nghiệp vụ (không gọi deriveAction của src). */
export function expectedAction(ep: EndpointInfo): string {
  const p = ep.path;
  if (ep.method === 'POST' && /\/auth\/login$/.test(p)) return 'login';
  if (/\/prescriptions\/:id\/sign$/.test(p)) return 'sign';
  if (/\/printed$/.test(p)) return 'print';
  if (/(export-pdf|\/pdf)(\/:token)?$/.test(p) || /\/pdf\/:token$/.test(p)) return 'export';
  return { GET: 'read', POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' }[ep.method] ?? 'read';
}
export const expectedOutcome = (status: number) => (status === 401 || status === 403 ? 'denied' : status >= 400 ? 'error' : 'success');

/** patientId chỉ "suy ra được" khi path chứa /patients/<uuid> hoặc /encounters/<uuid> (encounter→patient qua DB giả). */
export const ENCOUNTER_PATIENT = new Map([[uuid(1), uuid(777)]]);
export function expectedPatientId(ep: EndpointInfo): string | null {
  if (/\/patients\/:[A-Za-z]+/.test(ep.path)) return uuid(1);
  if (/\/encounters\/:[A-Za-z]+/.test(ep.path)) return ENCOUNTER_PATIENT.get(uuid(1)) ?? null;
  return null;
}

const SCHEMA = fs.readFileSync(path.resolve(SRC_ROOT, '../prisma/schema.prisma'), 'utf8');
/** occurredAt do DB sinh (@default(now())): fake chỉ gán mặc định nếu schema thật sự khai báo — không hardcode. */
export const OCCURRED_AT_DEFAULT_NOW = /occurredAt\s+DateTime\s+@default\(now\(\)\)/.test(SCHEMA);

export interface AuditPrismaOptions {
  failCreate?: boolean;
  failUserLookup?: boolean;
}
export function makeAuditPrisma(opts: AuditPrismaOptions = {}) {
  const rows: any[] = [];
  const state = { ...opts };
  let id = 0;
  const prisma: any = {
    rows,
    state,
    auditLog: {
      create: async ({ data }: any) => {
        if (state.failCreate) throw new Error('audit db down');
        const row = { auditId: BigInt(++id), ...(OCCURRED_AT_DEFAULT_NOW ? { occurredAt: new Date() } : {}), ...data };
        rows.push(row);
        return row;
      },
    },
    user: {
      findUnique: async ({ where }: any) => {
        if (state.failUserLookup) throw new Error('user lookup down');
        return { role: { roleCode: String(where.userId).replace(/^user-/, '') } };
      },
    },
    encounter: {
      findUnique: async ({ where }: any) => (ENCOUNTER_PATIENT.has(where.encounterId) ? { patientId: ENCOUNTER_PATIENT.get(where.encounterId) } : null),
    },
  };
  return prisma;
}

/** Bọc recordHttp THẬT để biết khi nào ghi nền đã xong (middleware ghi ở sự kiện 'finish'). */
export function trackAudit(app: INestApplication) {
  const svc = app.get(AuditLogService) as any;
  const orig = svc.recordHttp.bind(svc);
  let calls = 0;
  const pending: Promise<unknown>[] = [];
  svc.recordHttp = (...a: any[]) => {
    calls++;
    const p = orig(...a);
    pending.push(p);
    return p;
  };
  let requests = 0;
  return {
    markRequest: () => {
      requests++;
    },
    settle: async () => {
      for (let i = 0; i < 400 && calls < requests; i++) await new Promise((r) => setTimeout(r, 2));
      await Promise.all(pending.splice(0));
    },
    get calls() {
      return calls;
    },
  };
}
