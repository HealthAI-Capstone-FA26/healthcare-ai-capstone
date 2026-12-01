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

// Quyền cơ bản cho MỌI role đã đăng nhập: tài khoản cá nhân, thông báo, ETA hàng đợi, đặt/điều phối lịch.
const COMMON_GRANTS: Grant[] = [
    grant(Resource.USER, [READ, UPDATE], Scope.OWN), // logout, change-password, /users/me, /notifications*
    grant(Resource.ROLE, [READ], Scope.OWN), // GET /admin/permissions
    grant(Resource.ORGANIZATION, [READ], Scope.OWN), // GET /statistics/eta*
    grant(Resource.DOCTOR_SCHEDULE, [READ], Scope.OWN),
    grant(Resource.APPOINTMENT_SLOT, [READ], Scope.GROUP), // xem slot trống khi đặt lịch
    grant(Resource.CONSENT_POLICY, [READ], Scope.GROUP), // nội dung chính sách đồng ý (xử lý dữ liệu, huấn luyện AI)
    grant(Resource.DOCTOR, [READ], Scope.GROUP), // danh sách bác sĩ: chọn bác sĩ khi đặt lịch, điều phối khám
    grant(Resource.DOCTOR_DEPARTMENT, [READ], Scope.GROUP), // chuyên khoa / phòng khám
];

const ROLE_GRANTS: Record<string, Grant[]> = {
    // ─────────────────────────────────────────────────────────────────────────────────────────
    // PATIENT — cổng bệnh nhân (SE01 đặt lịch, SE03 thanh toán, SE06 xem đơn thuốc/tái khám). Chỉ dữ liệu của mình.
    // ─────────────────────────────────────────────────────────────────────────────────────────
    [ACTOR_ROLE.PATIENT]: [
        grant(Resource.PATIENT, CRU, Scope.OWN), // tự tạo / cập nhật hồ sơ của mình
        grant(Resource.APPOINTMENT, CRU, Scope.OWN), // đặt / xem / đổi / huỷ lịch của mình
        grant(Resource.QUEUE_TICKET, [READ], Scope.OWN), // xem số thứ tự của mình
        grant(Resource.INVOICE, [READ], Scope.OWN), // xem / tải hoá đơn PDF
        grant(Resource.PAYMENT, [CREATE, READ], Scope.OWN), // tự thanh toán QR/PayOS
        grant(Resource.PRESCRIPTION, [READ], Scope.OWN), // xem / tải đơn thuốc
        grant(Resource.CARE_PLAN, [READ], Scope.OWN), // xem lịch tái khám & hướng dẫn điều trị
        grant(Resource.CONSENT, [READ, UPDATE], Scope.OWN), // xem / rút đồng ý (huấn luyện AI) — quyền chủ thể dữ liệu
    ],

    // ─────────────────────────────────────────────────────────────────────────────────────────
    // RECEPTIONIST — SE01 tiếp đón + SE03 thu phí. Không có dữ liệu lâm sàng ngoài lý do khám.
    // ─────────────────────────────────────────────────────────────────────────────────────────
    [ACTOR_ROLE.RECEPTIONIST]: [
        grant(Resource.PATIENT, CRU, Scope.GROUP), // tạo / tra cứu / cập nhật hồ sơ hành chính
        grant(Resource.APPOINTMENT, CRU, Scope.GROUP), // đặt lịch hộ bệnh nhân
        grant(Resource.APPOINTMENT, [UPDATE], Scope.ALL), // sync-patient / confirm / no-show / cancel
        grant(Resource.DOCTOR_SCHEDULE, [READ], Scope.GROUP), // xem lịch bác sĩ khi xếp lịch
        grant(Resource.QUEUE_TICKET, [CREATE, READ], Scope.GROUP), // cấp số cho bệnh nhân vãng lai
        grant(Resource.QUEUE_TICKET, [UPDATE], Scope.ALL), // gọi số / kết thúc lượt gọi
        grant(Resource.ENCOUNTER, CRU, Scope.GROUP), // mở lượt khám khi check-in
        grant(Resource.CHIEF_COMPLAINT, CRU, Scope.GROUP), // ghi nhận lý do khám / triệu chứng
        grant(Resource.IDENTITY_VERIFICATION, [CREATE, READ], Scope.GROUP), // xác minh CCCD / thẻ BHYT
        grant(Resource.PAYER, [READ], Scope.GROUP), // tra cứu đơn vị bảo hiểm khi xác minh thẻ
        grant(Resource.CONSENT, CRU, Scope.GROUP), // thu thập đồng ý xử lý dữ liệu / huấn luyện AI
        grant(Resource.DOCTOR_QUEUE_ENTRY, [READ], Scope.GROUP), // theo dõi hàng đợi bác sĩ
        grant(Resource.INVOICE, CRU, Scope.ALL), // lập / sửa hoá đơn (không xoá)
        grant(Resource.PAYMENT, [CREATE, UPDATE], Scope.ALL), // thu tiền mặt / xác nhận đối soát
        grant(Resource.PAYMENT, [READ], Scope.GROUP),
    ],

    // ─────────────────────────────────────────────────────────────────────────────────────────
    // NURSE — SE02 đo sinh hiệu, phân luồng vào phòng bác sĩ.
    // ─────────────────────────────────────────────────────────────────────────────────────────
    [ACTOR_ROLE.NURSE]: [
        grant(Resource.PATIENT, [READ], Scope.GROUP),
        grant(Resource.ENCOUNTER, [READ, UPDATE], Scope.GROUP), // route-doctor, xem lượt khám
        grant(Resource.CHIEF_COMPLAINT, [READ], Scope.GROUP),
        grant(Resource.DOCTOR_QUEUE_ENTRY, [CREATE, READ, UPDATE], Scope.GROUP), // triage: đưa bệnh nhân vào hàng đợi bác sĩ
        grant(Resource.OBSERVATION, CRU, Scope.GROUP), // sinh hiệu, BMI, cờ cảnh báo (không xoá)
        grant(Resource.DEVICE, [READ], Scope.GROUP), // thiết bị đo (huyết áp, SpO2, nhiệt kế)
        grant(Resource.PROCEDURE, [READ], Scope.GROUP),
        grant(Resource.MEDICATION, [READ], Scope.GROUP),
        grant(Resource.ALLERGY, [READ], Scope.ALL), // xem dị ứng / bệnh nền để cảnh báo (không sửa)
        grant(Resource.CONDITION, [READ], Scope.ALL),
    ],

    // ─────────────────────────────────────────────────────────────────────────────────────────
    // LAB_STAFF — SE04 thực hiện cận lâm sàng: xét nghiệm máu, ECG, siêu âm tim, X-quang.
    // ─────────────────────────────────────────────────────────────────────────────────────────
    [ACTOR_ROLE.LAB_STAFF]: [
        grant(Resource.PATIENT, [READ], Scope.GROUP),
        grant(Resource.ENCOUNTER, [READ, UPDATE], Scope.GROUP),
        grant(Resource.ORGANIZATION, [READ], Scope.GROUP), // danh sách phòng Lab
        grant(Resource.DEVICE, [READ], Scope.GROUP), // máy ECG / siêu âm / X-quang
        grant(Resource.PROCEDURE, [READ, UPDATE], Scope.GROUP), // tiếp nhận & cập nhật trạng thái lab task
        grant(Resource.OBSERVATION, CRUD, Scope.GROUP), // kết quả xét nghiệm, ECG, cảnh báo
        grant(Resource.IMAGING_STUDY, CRU, Scope.GROUP), // tải lên / cập nhật ảnh siêu âm, X-quang
    ],

    // ─────────────────────────────────────────────────────────────────────────────────────────
    // DOCTOR — SE02 khám & chỉ định, SE05 kết luận, SE06 kê đơn & hẹn tái khám.
    // ─────────────────────────────────────────────────────────────────────────────────────────
    [ACTOR_ROLE.DOCTOR]: [
        grant(Resource.APPOINTMENT, [READ], Scope.GROUP),
        grant(Resource.APPOINTMENT, [CREATE], Scope.GROUP), // đặt lịch tái khám cho bệnh nhân
        grant(Resource.APPOINTMENT, [UPDATE], Scope.OWN), // bắt đầu / hoàn tất khám
        grant(Resource.PATIENT, [READ], Scope.GROUP),
        grant(Resource.ENCOUNTER, [READ, UPDATE], Scope.GROUP),
        grant(Resource.CHIEF_COMPLAINT, [READ], Scope.GROUP),
        grant(Resource.DOCTOR_QUEUE_ENTRY, [READ, UPDATE], Scope.GROUP),
        grant(Resource.CONDITION, [DELETE], Scope.GROUP), // gỡ chẩn đoán nhập sai
        grant(Resource.CONDITION, CRU, Scope.ALL), // chẩn đoán ICD-10 + tiền sử bệnh
        grant(Resource.ALLERGY, CRU, Scope.ALL),
        grant(Resource.IMMUNIZATION, [READ], Scope.GROUP), // tiền sử tiêm chủng
        grant(Resource.PROCEDURE, CRU, Scope.GROUP), // chỉ định xét nghiệm / thăm dò
        grant(Resource.OBSERVATION, CRU, Scope.GROUP), // phát hiện lâm sàng + xem kết quả
        grant(Resource.IMAGING_STUDY, [READ], Scope.GROUP), // xem ảnh siêu âm / X-quang
        grant(Resource.CARE_PLAN, CRU, Scope.GROUP), // kế hoạch điều trị / tư vấn / hẹn tái khám
        grant(Resource.MEDICATION, [READ], Scope.GROUP), // danh mục thuốc quốc gia
        grant(Resource.PRESCRIPTION, CRU, Scope.OWN), // kê đơn, ký số (update)
        grant(Resource.PRESCRIPTION, [READ], Scope.GROUP), // xem đơn cũ của bệnh nhân (tương tác thuốc)
        grant(Resource.CONSENT, [READ], Scope.GROUP), // kiểm tra đồng ý trước khi dùng AI / dữ liệu huấn luyện
    ],

    // ─────────────────────────────────────────────────────────────────────────────────────────
    // ADMIN — chỉ quản trị: tài khoản, phân quyền, nhân sự, danh mục, cấu hình, báo cáo vận hành.
    // Không có quyền lâm sàng (patient, encounter, observation, condition, allergy, prescription, procedure,
    // care-plan, chief-complaint, imaging-study, immunization, consent, identity-verification).
    // Scope all bao hàm group và own nên ADMIN vẫn qua được các route dùng chung (user/role/doctor... scope own/group).
    // ─────────────────────────────────────────────────────────────────────────────────────────
    [ACTOR_ROLE.ADMIN]: [
        // Tài khoản & phân quyền
        grant(Resource.USER, CRUD, Scope.ALL), // tạo / khoá tài khoản nhân viên
        grant(Resource.ROLE, CRUD, Scope.ALL), // /admin/roles/:id/permissions

        // Nhân sự & tổ chức
        grant(Resource.DOCTOR, CRUD, Scope.ALL), // hồ sơ bác sĩ
        grant(Resource.DOCTOR_DEPARTMENT, CRUD, Scope.ALL), // chuyên khoa
        grant(Resource.DOCTOR_SCHEDULE, CRUD, Scope.ALL), // lịch làm việc
        grant(Resource.PROVIDER, CRUD, Scope.ALL),
        grant(Resource.ORGANIZATION, CRUD, Scope.ALL), // cơ sở, phòng khám, phòng Lab

        // Cấu hình hệ thống & danh mục
        grant(Resource.APPOINTMENT_SLOT, CRUD, Scope.ALL), // cấu hình khung giờ
        grant(Resource.SECURITY_CONFIG, CRUD, Scope.ALL), // cấu hình bảo mật, tra cứu audit log
        grant(Resource.CONSENT_POLICY, CRUD, Scope.ALL), // chính sách đồng ý
        grant(Resource.MEDICATION, CRUD, Scope.ALL), // danh mục thuốc (nội dung danh mục, không phải đơn thuốc)
        grant(Resource.DEVICE, CRUD, Scope.ALL), // thiết bị
        grant(Resource.SUPPLY, CRUD, Scope.ALL), // vật tư
        grant(Resource.PAYER, CRUD, Scope.ALL), // đơn vị bảo hiểm / bảng giá

        // Báo cáo & giám sát vận hành (chỉ đọc, không chỉnh sửa nghiệp vụ)
        grant(Resource.APPOINTMENT, [READ], Scope.ALL),
        grant(Resource.QUEUE_TICKET, [READ], Scope.ALL),
        grant(Resource.DOCTOR_QUEUE_ENTRY, [READ], Scope.ALL),
        grant(Resource.INVOICE, [READ], Scope.ALL), // báo cáo doanh thu
        grant(Resource.PAYMENT, [READ], Scope.ALL),
        grant(Resource.CLAIM, [READ], Scope.ALL),
        grant(Resource.CLAIMS_TRANSACTION, [READ], Scope.ALL),
        grant(Resource.PAYER_TRANSITION, [READ], Scope.ALL),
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
