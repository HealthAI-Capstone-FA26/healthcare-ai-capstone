import 'reflect-metadata';
import { seedRoles } from '../../../../prisma/seeds/01-role.seed';
import { seedPermissions } from '../../../../prisma/seeds/02-permission.seed';
import { seedRolePermissions } from '../../../../prisma/seeds/03-role-permission.seed';

export const ROLES = ['PATIENT', 'RECEPTIONIST', 'NURSE', 'DOCTOR', 'LAB_STAFF', 'ADMIN'] as const;
export type RoleName = (typeof ROLES)[number];
export const PRINCIPALS = [...ROLES, 'anonymous'] as const;
export type Principal = (typeof PRINCIPALS)[number];

/**
 * ORACLE role -> permission: chạy NGUYÊN VĂN 3 seed thật (01-role, 02-permission, 03-role-permission) trên một Prisma giả
 * in-memory rồi thu dữ liệu `rolePermission.createMany`. Không chép tay bảng quyền.
 */
export async function buildSeedOracle(): Promise<Map<string, string[]>> {
  const roles: any[] = [];
  const permissions: any[] = [];
  const rolePermissions: any[] = [];
  const prisma: any = {
    role: {
      upsert: async ({ where, create }: any) => {
        let r = roles.find((x) => x.roleCode === where.roleCode);
        if (!r) roles.push((r = { roleId: `role-${roles.length + 1}`, ...create }));
        return r;
      },
      findMany: async () => roles,
    },
    permission: {
      createMany: async ({ data }: any) => {
        for (const d of data) if (!permissions.find((p) => p.permissionCode === d.permissionCode)) permissions.push({ permissionId: `perm-${permissions.length + 1}`, ...d });
      },
      count: async () => permissions.length,
      findMany: async () => permissions,
    },
    rolePermission: {
      createMany: async ({ data }: any) => {
        rolePermissions.push(...data);
      },
    },
  };
  const log = console.log;
  console.log = () => undefined; // seed in log; tắt cho gọn
  try {
    await seedRoles(prisma);
    await seedPermissions(prisma);
    await seedRolePermissions(prisma);
  } finally {
    console.log = log;
  }
  const codeById = new Map(permissions.map((p) => [p.permissionId, p.permissionCode as string]));
  const roleCodeById = new Map(roles.map((r) => [r.roleId, r.roleCode as string]));
  const out = new Map<string, string[]>();
  for (const rp of rolePermissions) {
    const rc = roleCodeById.get(rp.roleId)!;
    out.set(rc, [...(out.get(rc) ?? []), codeById.get(rp.permissionId)!]);
  }
  return out;
}

const RANK: Record<string, number> = { own: 1, group: 2, all: 3 };

/** Oracle ĐỘC LẬP đánh giá "granted có thoả required không" (không dùng hasPermissionScope của src). */
export function oracleAllowsPermission(granted: string[], required: string): boolean {
  const [r, a, s] = required.split(':');
  return granted.some((g) => {
    const [gr, ga, gs] = g.split(':');
    return gr === r && ga === a && (RANK[gs] ?? 0) >= (RANK[s] ?? 99);
  });
}

/**
 * Oracle actor-role DUYỆT TAY (@AllowActorRoles) — đọc từ Commitment/nghiệp vụ, KHÔNG sinh từ metadata của controller.
 * Khoá: "METHOD /path". '*' = mọi user đã đăng nhập.
 * CẦN OWNER XÁC NHẬN.
 */
const CLINICAL_READ: RoleName[] = ['DOCTOR', 'NURSE', 'ADMIN'];
const DOCTOR_ONLY: RoleName[] = ['DOCTOR'];
const ADMIN_ONLY: RoleName[] = ['ADMIN'];
export const ACTOR_ROLE_ORACLE: Record<string, RoleName[] | '*'> = {
  'DELETE /api/v1/doctor-examination/encounters/:encounterId/diagnoses/:diagnosisId': DOCTOR_ONLY,
  'GET /api/v1/doctor-examination/encounters/:encounterId/clinical-examination': CLINICAL_READ,
  'GET /api/v1/doctor-examination/encounters/:encounterId/diagnoses': CLINICAL_READ,
  'GET /api/v1/doctor-examination/encounters/:encounterId/overview': CLINICAL_READ,
  'GET /api/v1/doctor-examination/encounters/:encounterId/test-orders': CLINICAL_READ,
  'GET /api/v1/doctor-examination/services': CLINICAL_READ,
  'GET /api/v1/doctor-examination/test-orders/:orderId': CLINICAL_READ,
  'GET /api/v1/pki/authorities': ADMIN_ONLY,
  'GET /api/v1/pki/ca-certificate': '*',
  'GET /api/v1/pki/certificates': ADMIN_ONLY,
  'GET /api/v1/pki/crl': '*',
  'PATCH /api/v1/doctor-examination/encounters/:encounterId/diagnoses/:diagnosisId': DOCTOR_ONLY,
  'PATCH /api/v1/doctor-examination/test-order-items/:orderItemId/cancel': DOCTOR_ONLY,
  'POST /api/v1/doctor-examination/encounters/:encounterId/clinical-examination': DOCTOR_ONLY,
  'POST /api/v1/doctor-examination/encounters/:encounterId/diagnoses': DOCTOR_ONLY,
  'POST /api/v1/doctor-examination/encounters/:encounterId/start': DOCTOR_ONLY,
  'POST /api/v1/doctor-examination/encounters/:encounterId/test-orders': DOCTOR_ONLY,
  'POST /api/v1/lab-results/encounters/:encounterId/send-zalo-test': ['ADMIN', 'LAB_STAFF', 'DOCTOR'],
  'POST /api/v1/pki/authorities/trust': ADMIN_ONLY,
  'POST /api/v1/pki/certificates/:certificateId/revoke': ADMIN_ONLY,
  'POST /api/v1/pki/doctors/:doctorId/certificates': ADMIN_ONLY,
  'POST /api/v1/pki/doctors/:doctorId/certificates/import': ADMIN_ONLY,
};

/**
 * Allow-list endpoint KHÔNG cần JWT (17 endpoint) — mục 4 của prompt, duyệt tay. `PATCH /appointments/:id/check-in`
 * cố ý KHÔNG nằm trong danh sách. `POST /queue-tickets/at-hospital` (kiosk) cần owner xác nhận.
 */
export const PUBLIC_ALLOW_LIST: readonly string[] = [
  'GET /api/v1/health',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/verify-otp',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/refresh-token',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/forgot-password/verify-otp',
  'POST /api/v1/auth/forgot-password/reset-password',
  'GET /api/v1/doctors',
  'GET /api/v1/doctors/:id',
  'GET /api/v1/doctors/:id/slots',
  'POST /api/v1/appointments/guest/request-otp',
  'POST /api/v1/appointments/guest/verify-otp',
  'POST /api/v1/payments/bank-transfer/webhook',
  'POST /api/v1/zalo-bot/webhook',
  'GET /api/v1/zalo-bot/pdf/:token',
  'POST /api/v1/queue-tickets/at-hospital',
];

/**
 * Danh sách "PHẢI BỊ TỪ CHỐI" duyệt tay cho endpoint PHI/PKI nhạy cảm (kiểm tra chéo độc lập với cả metadata lẫn seed).
 * [method+path-regex, vai trò bị cấm]. CẦN OWNER XÁC NHẬN.
 */
export const MUST_DENY: { id: string; re: RegExp; roles: RoleName[] }[] = [
  { id: 'pki-admin-only', re: /^(GET|POST|PATCH|PUT|DELETE) \/api\/v1\/pki\/(authorities|certificates|doctors)/, roles: ['PATIENT', 'RECEPTIONIST', 'NURSE', 'DOCTOR', 'LAB_STAFF'] },
  { id: 'audit-admin-only', re: /^GET \/api\/v1\/audit-logs/, roles: ['PATIENT', 'RECEPTIONIST', 'NURSE', 'DOCTOR', 'LAB_STAFF'] },
  { id: 'prescription-create-no-patient', re: /^POST \/api\/v1\/prescriptions$/, roles: ['PATIENT', 'RECEPTIONIST', 'NURSE', 'LAB_STAFF'] },
  { id: 'role-admin-only', re: /^(POST|PUT|PATCH|DELETE) \/api\/v1\/admin\/roles/, roles: ['PATIENT', 'RECEPTIONIST', 'NURSE', 'DOCTOR', 'LAB_STAFF'] },
];
