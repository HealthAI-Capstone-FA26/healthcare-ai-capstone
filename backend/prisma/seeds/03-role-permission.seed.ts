import { PrismaService } from 'prisma/prisma.service';
import { ACTOR_ROLE } from '../../src/common/constants/actor-role.constant';
import {
    Action,
    PERMISSIONS_DICTIONARY,
    Resource,
    Scope,
} from '../../src/common/constants/permissions.dictionary';

/**
 * Gán permission (resource:action:scope) cho từng role. PHẢI chạy SAU 01-role và 02-permission.
 *
 * Quy tắc scope (xem src/common/utils/permission.util.ts): all(3) >= group(2) >= own(1) — có scope rộng hơn
 * thì tự qua được route yêu cầu scope hẹp hơn, nên mỗi role chỉ cần gán scope CAO NHẤT mà route của nó yêu cầu.
 *   - own   : chỉ dữ liệu của chính mình (bệnh nhân, thao tác tài khoản cá nhân)
 *   - group : nhân viên nghiệp vụ trong cùng cơ sở (lễ tân, điều dưỡng, kỹ thuật viên, bác sĩ)
 *   - all   : toàn hệ thống (quản trị; vài API lễ tân như thu tiền, đổi trạng thái lịch hẹn)
 *
 * Nguyên tắc phân quyền (RBAC phòng khám ngoại tim mạch, tuân thủ Nghị định 13/2023/NĐ-CP):
 *   1. Least privilege: mỗi role chỉ có quyền phục vụ đúng bước của luồng khám SE01–SE07.
 *   2. Tách biệt nhiệm vụ: ADMIN chỉ quản trị (tài khoản, phân quyền, nhân sự, danh mục, cấu hình, báo cáo vận hành),
 *      KHÔNG đọc/sửa dữ liệu lâm sàng (hồ sơ bệnh nhân, sinh hiệu, chẩn đoán, đơn thuốc, kết quả cận lâm sàng).
 *   3. Dữ liệu lâm sàng không xoá cứng: chỉ DOCTOR xoá được chẩn đoán nhập sai (condition) và LAB_STAFF xoá được
 *      observation do chính nghiệp vụ lab sinh ra (cảnh báo/kết quả nhập nhầm). Không role nào khác có DELETE lâm sàng.
 *   4. Chỉ quyền cần ĐỌC thì chỉ gán READ (vd. điều dưỡng đọc dị ứng/bệnh nền nhưng không sửa).
 *
 * Seed mặc định chỉ THÊM (skipDuplicates), không xoá quyền đã gán tay qua API /admin/roles/:id/permissions.
 * Nếu DB đã chạy bản seed cũ (ADMIN từng có toàn bộ scope all, gồm cả quyền lâm sàng), chạy MỘT LẦN với
 * SEED_RESET_ROLE_PERMISSIONS=true để xoá toàn bộ role-permission của các role trong plan rồi gán lại đúng theo file này.
 */

type Grant = { resource: Resource; actions: Action[]; scope: Scope };

const { CREATE, READ, UPDATE, DELETE } = Action;
const CRU = [CREATE, READ, UPDATE];
const CRUD = [CREATE, READ, UPDATE, DELETE];

const grant = (resource: Resource, actions: Action[], scope: Scope): Grant => ({ resource, actions, scope });

const SCOPE_RANK: Record<string, number> = {
    [Scope.OWN]: 1,
    [Scope.GROUP]: 2,
    [Scope.ALL]: 3,
};

// Quyền cơ bản cho MỌI role đã đăng nhập. Chỉ để ở đây quyền mà role nào cũng thực sự dùng.
// Danh sách bác sĩ / slot trống là API public nên không cần cấp quyền.
const COMMON_GRANTS: Grant[] = [
    grant(Resource.USER, [READ, UPDATE], Scope.OWN), // logout, change-password, /users/me, /notifications*
    grant(Resource.ORGANIZATION, [READ], Scope.OWN), // GET /statistics/eta*
];

// Mỗi grant phải tương ứng với ít nhất 1 route/nhánh service hiện có. Có API mới thì mới thêm quyền.
const ROLE_GRANTS: Record<string, Grant[]> = {
    // PATIENT: chỉ dữ liệu của mình.
    [ACTOR_ROLE.PATIENT]: [
        grant(Resource.PATIENT, CRU, Scope.OWN),
        grant(Resource.ALLERGY, CRU, Scope.OWN),
        grant(Resource.CONDITION, CRU, Scope.OWN),
        grant(Resource.APPOINTMENT, CRU, Scope.OWN),
        grant(Resource.DOCTOR_SCHEDULE, [READ], Scope.OWN),
        grant(Resource.CONSENT_POLICY, [READ], Scope.GROUP),
        grant(Resource.INVOICE, [READ], Scope.OWN),
        grant(Resource.PAYMENT, [CREATE, READ], Scope.OWN),
        grant(Resource.PRESCRIPTION, [READ], Scope.OWN),
    ],

    // RECEPTIONIST: tiếp đón + thu phí.
    [ACTOR_ROLE.RECEPTIONIST]: [
        grant(Resource.PATIENT, CRU, Scope.GROUP),
        grant(Resource.APPOINTMENT, [CREATE, READ], Scope.GROUP),
        grant(Resource.APPOINTMENT, [UPDATE], Scope.ALL), // confirm / check-in / no-show / cancel
        grant(Resource.DOCTOR_SCHEDULE, [READ], Scope.OWN),
        grant(Resource.QUEUE_TICKET, [READ], Scope.GROUP),
        grant(Resource.QUEUE_TICKET, [UPDATE], Scope.ALL),
        grant(Resource.ENCOUNTER, CRU, Scope.GROUP),
        grant(Resource.CHIEF_COMPLAINT, [CREATE, READ], Scope.GROUP),
        grant(Resource.IDENTITY_VERIFICATION, [CREATE, READ], Scope.GROUP),
        grant(Resource.CONSENT_POLICY, [READ], Scope.GROUP),
        grant(Resource.CONSENT, CRU, Scope.GROUP),
        grant(Resource.DOCTOR_QUEUE_ENTRY, [READ], Scope.GROUP),
        grant(Resource.INVOICE, CRU, Scope.ALL),
        grant(Resource.PAYMENT, [CREATE, UPDATE], Scope.ALL),
        grant(Resource.PAYMENT, [READ], Scope.GROUP),
    ],

    // NURSE: sinh hiệu + phân luồng.
    [ACTOR_ROLE.NURSE]: [
        grant(Resource.PATIENT, [READ], Scope.GROUP),
        grant(Resource.ENCOUNTER, [READ, UPDATE], Scope.GROUP), // route-doctor
        grant(Resource.CHIEF_COMPLAINT, [READ], Scope.GROUP),
        grant(Resource.DOCTOR_QUEUE_ENTRY, [READ, UPDATE], Scope.GROUP),
        grant(Resource.OBSERVATION, CRU, Scope.GROUP),
        grant(Resource.PROCEDURE, [READ], Scope.GROUP),
        grant(Resource.ALLERGY, [READ], Scope.ALL),
        grant(Resource.CONDITION, [READ], Scope.ALL),
    ],

    // LAB_STAFF: thực hiện cận lâm sàng. Không cập nhật lượt khám.
    [ACTOR_ROLE.LAB_STAFF]: [
        grant(Resource.PATIENT, [READ], Scope.GROUP),
        grant(Resource.ENCOUNTER, [READ], Scope.GROUP),
        grant(Resource.ORGANIZATION, [READ], Scope.GROUP), // phòng Lab
        grant(Resource.PROCEDURE, [READ, UPDATE], Scope.GROUP),
        grant(Resource.OBSERVATION, CRUD, Scope.GROUP),
    ],

    // DOCTOR: khám, chỉ định, kết luận, kê đơn.
    [ACTOR_ROLE.DOCTOR]: [
        grant(Resource.APPOINTMENT, [CREATE, READ], Scope.GROUP),
        grant(Resource.APPOINTMENT, [UPDATE], Scope.OWN),
        grant(Resource.DOCTOR_SCHEDULE, [READ], Scope.OWN),
        grant(Resource.PATIENT, [READ], Scope.GROUP),
        grant(Resource.ENCOUNTER, [READ, UPDATE], Scope.GROUP),
        grant(Resource.CHIEF_COMPLAINT, [READ], Scope.GROUP),
        grant(Resource.DOCTOR_QUEUE_ENTRY, [READ, UPDATE], Scope.GROUP),
        grant(Resource.CONDITION, CRU, Scope.ALL),
        grant(Resource.CONDITION, [DELETE], Scope.GROUP),
        grant(Resource.ALLERGY, CRU, Scope.ALL),
        grant(Resource.PROCEDURE, CRU, Scope.GROUP),
        grant(Resource.OBSERVATION, CRU, Scope.GROUP),
        grant(Resource.CARE_PLAN, [READ, UPDATE], Scope.GROUP),
        grant(Resource.MEDICATION, [READ], Scope.GROUP),
        grant(Resource.PRESCRIPTION, CRU, Scope.OWN),
        grant(Resource.PRESCRIPTION, [READ], Scope.GROUP), // xem đơn của bệnh nhân (own = chỉ đơn của chính mình)
        grant(Resource.CONSENT_POLICY, [READ], Scope.GROUP),
        grant(Resource.CONSENT, [READ], Scope.GROUP),
    ],

    // ADMIN: chỉ quản trị và giám sát vận hành, không có quyền lâm sàng.
    [ACTOR_ROLE.ADMIN]: [
        grant(Resource.USER, [READ, UPDATE], Scope.ALL),
        grant(Resource.ROLE, [READ, UPDATE], Scope.ALL),
        grant(Resource.DOCTOR, [CREATE, UPDATE], Scope.ALL),
        grant(Resource.DOCTOR_SCHEDULE, CRU, Scope.ALL),
        grant(Resource.ORGANIZATION, CRUD, Scope.ALL),
        grant(Resource.SECURITY_CONFIG, CRU, Scope.ALL),
        grant(Resource.CONSENT_POLICY, [READ], Scope.ALL),
        grant(Resource.MEDICATION, [READ], Scope.ALL),
        grant(Resource.APPOINTMENT, [READ], Scope.ALL),
        grant(Resource.QUEUE_TICKET, [READ], Scope.ALL),
        grant(Resource.DOCTOR_QUEUE_ENTRY, [READ], Scope.ALL),
        grant(Resource.INVOICE, [READ], Scope.ALL),
        grant(Resource.INVOICE, [CREATE, UPDATE], Scope.GROUP), // /examination-fees (service chỉ cho ADMIN)
        grant(Resource.PAYMENT, [READ], Scope.ALL),
    ],
};

export async function seedRolePermissions(
    prisma: PrismaService,
    options: { reset?: boolean } = {},
): Promise<void> {
    const reset = options.reset ?? process.env.SEED_RESET_ROLE_PERMISSIONS === 'true';
    const validCodes = new Set(PERMISSIONS_DICTIONARY.map((item) => item.code));

    // Gộp grant → danh sách code; mỗi (resource, action) chỉ giữ scope CAO NHẤT (all > group > own).
    const expand = (grants: Grant[]): string[] => {
        const highest = new Map<string, Scope>();
        for (const { resource, actions, scope } of grants) {
            for (const action of actions) {
                const code = `${resource}:${action}:${scope}`;
                if (!validCodes.has(code)) {
                    throw new Error(`Permission '${code}' không có trong PERMISSIONS_DICTIONARY.`);
                }
                const key = `${resource}:${action}`;
                const current = highest.get(key);
                if (!current || SCOPE_RANK[scope] > SCOPE_RANK[current]) {
                    highest.set(key, scope);
                }
            }
        }
        return [...highest.entries()].map(([key, scope]) => `${key}:${scope}`);
    };

    const roles = await prisma.role.findMany();
    const permissions = await prisma.permission.findMany();
    const roleIdByCode = new Map(roles.map((r) => [r.roleCode, r.roleId]));
    const permissionIdByCode = new Map(permissions.map((p) => [p.permissionCode, p.permissionId]));

    const plan: Record<string, string[]> = Object.fromEntries(
        Object.entries(ROLE_GRANTS).map(([roleCode, grants]) => [roleCode, expand([...COMMON_GRANTS, ...grants])]),
    );

    for (const [roleCode, codes] of Object.entries(plan)) {
        const roleId = roleIdByCode.get(roleCode);
        if (!roleId) {
            throw new Error(`Không tìm thấy role '${roleCode}' — cần chạy 01-role.seed trước.`);
        }

        const data = codes.map((code) => {
            const permissionId = permissionIdByCode.get(code);
            if (!permissionId) {
                throw new Error(`Không tìm thấy permission '${code}' trong DB — cần chạy 02-permission.seed trước.`);
            }
            return { roleId, permissionId };
        });

        if (reset) {
            await prisma.$transaction([
                prisma.rolePermission.deleteMany({ where: { roleId } }),
                prisma.rolePermission.createMany({ data, skipDuplicates: true }),
            ]);
            console.log(`Role ${roleCode}: RESET và gán ${data.length} permissions`);
        } else {
            await prisma.rolePermission.createMany({ data, skipDuplicates: true });
            console.log(`Role ${roleCode}: gán ${data.length} permissions`);
        }
    }
}
