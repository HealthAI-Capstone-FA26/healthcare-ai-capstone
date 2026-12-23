import 'dotenv/config';
import * as bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from 'prisma/prisma.service';
import { ACTOR_ROLE } from '../../src/common/constants/actor-role.constant';
import { seedRoles } from './01-role.seed';
import { seedPermissions } from './02-permission.seed';
import { seedConsentPolicies } from './04-consent-policy.seed';
import { seedDiagnosticRooms } from './05-diagnostic-room.seed';
import { seedServiceCatalog } from './06-service-catalog.seed';
import { seedResultParameters } from './07-result-parameter.seed';
import { seedVitalSignItems } from './08-vital-sign-item.seed';
import { seedVitalSignThresholds } from './09-vital-sign-threshold.seed';
import { seedResultParameterThresholds } from './20-result-parameter-threshold.seed';

export async function seedLabAccount(prisma: PrismaService | PrismaClient): Promise<void> {
    const db = prisma as PrismaService;

    // 1. Đảm bảo tất cả các Roles chuẩn tồn tại
    await seedRoles(db);
    await seedPermissions(db);

    const roles = await prisma.role.findMany();
    const roleMap = new Map(roles.map((r) => [r.roleCode, r.roleId]));

    // Gán full permissions cho các role nội bộ (trừ PATIENT chỉ giữ các quyền scope :own đã gán ở 03-role-permission.seed.ts)
    const allPermissions = await prisma.permission.findMany();
    if (allPermissions.length > 0) {
        const patientRoleObj = roles.find((r) => r.roleCode.toUpperCase() === ACTOR_ROLE.PATIENT.toUpperCase());
        if (patientRoleObj) {
            const nonOwnPermIds = allPermissions
                .filter((p) => !p.permissionCode.endsWith(':own'))
                .map((p) => p.permissionId);
            if (nonOwnPermIds.length > 0) {
                await prisma.rolePermission.deleteMany({
                    where: {
                        roleId: patientRoleObj.roleId,
                        permissionId: { in: nonOwnPermIds },
                    },
                });
            }
        }

        const rolePermData: { roleId: string; permissionId: string }[] = [];
        for (const r of roles) {
            const isPatientRole = r.roleCode.toUpperCase() === ACTOR_ROLE.PATIENT.toUpperCase();
            for (const p of allPermissions) {
                if (isPatientRole && !p.permissionCode.endsWith(':own')) {
                    continue;
                }
                rolePermData.push({ roleId: r.roleId, permissionId: p.permissionId });
            }
        }
        await prisma.rolePermission.createMany({
            data: rolePermData,
            skipDuplicates: true,
        });
    }

    const defaultPasswordHash = await bcrypt.hash('Password123@', 10);
    const adminPasswordHash = await bcrypt.hash('Admin@123', 10);

    // Helper tạo User + UserProfile
    const upsertAccount = async (opts: {
        email: string;
        passwordHash: string;
        roleCode: string;
        fullName: string;
        phoneNumber: string;
    }) => {
        const roleId = roleMap.get(opts.roleCode)!;
        const user = await prisma.user.upsert({
            where: { email: opts.email },
            update: {
                passwordHash: opts.passwordHash,
                status: 'active',
                emailVerified: true,
                failedLoginAttempts: 0,
                lockedUntil: null,
                roleId,
            },
            create: {
                email: opts.email,
                passwordHash: opts.passwordHash,
                status: 'active',
                emailVerified: true,
                roleId,
            },
        });

        await prisma.userProfile.upsert({
            where: { userId: user.userId },
            update: {
                fullName: opts.fullName,
                phoneNumber: opts.phoneNumber,
            },
            create: {
                userId: user.userId,
                fullName: opts.fullName,
                phoneNumber: opts.phoneNumber,
            },
        });

        return user;
    };

    // 2. Tài khoản ADMIN: admin@gmail.com / Admin@123
    const adminUser = await upsertAccount({
        email: 'admin@gmail.com',
        passwordHash: adminPasswordHash,
        roleCode: ACTOR_ROLE.ADMIN,
        fullName: 'Quản trị viên Hệ thống (Admin)',
        phoneNumber: '0900000001',
    });

    // 3. Tài khoản DOCTOR (3 bác sĩ để xoay ca 2/3 ca phủ đủ cả 3 ca/ngày): Password123@
    const doctorSeeds = [
        {
            email: 'doctor@gmail.com',
            doctorCode: 'DOC-001',
            fullName: 'BS.CKII Nguyễn Văn Tim',
            title: 'BS.CKII',
            licenseNumber: 'CCHN-TIM-001',
            specialization: 'general_cardiology',
            phoneNumber: '0900000002',
        },
        {
            email: 'doctor2@gmail.com',
            doctorCode: 'DOC-002',
            fullName: 'BS.CKI Lê Thị Mạch',
            title: 'BS.CKI',
            licenseNumber: 'CCHN-TIM-002',
            specialization: 'interventional_cardiology',
            phoneNumber: '0900000012',
        },
        {
            email: 'doctor3@gmail.com',
            doctorCode: 'DOC-003',
            fullName: 'ThS.BS Phạm Minh Huyết',
            title: 'ThS.BS',
            licenseNumber: 'CCHN-TIM-003',
            specialization: 'electrophysiology',
            phoneNumber: '0900000013',
        },
    ];

    const doctorUsers: { email: string }[] = [];
    for (const doc of doctorSeeds) {
        const docUser = await upsertAccount({
            email: doc.email,
            passwordHash: defaultPasswordHash,
            roleCode: ACTOR_ROLE.DOCTOR,
            fullName: doc.fullName,
            phoneNumber: doc.phoneNumber,
        });
        doctorUsers.push({ email: docUser.email });

        await prisma.doctor.upsert({
            where: { userId: docUser.userId },
            update: {
                fullName: doc.fullName,
                title: doc.title,
                specialization: doc.specialization,
                isActive: true,
            },
            create: {
                userId: docUser.userId,
                doctorCode: doc.doctorCode,
                fullName: doc.fullName,
                title: doc.title,
                licenseNumber: doc.licenseNumber,
                specialization: doc.specialization,
                isActive: true,
            },
        });
    }

    // 4. Tài khoản RECEPTIONIST: receptionist@gmail.com / Password123@
    const receptionistUser = await upsertAccount({
        email: 'receptionist@gmail.com',
        passwordHash: defaultPasswordHash,
        roleCode: ACTOR_ROLE.RECEPTIONIST,
        fullName: 'Lễ tân Nguyễn Thị Tiếp Đón',
        phoneNumber: '0900000003',
    });

    // 5. Tài khoản NURSE (3 điều dưỡng): Password123@
    const nurseSeeds = [
        { email: 'nurse@gmail.com', fullName: 'ĐD. Trần Thị Điều Dưỡng', phoneNumber: '0900000004' },
        { email: 'nurse2@gmail.com', fullName: 'ĐD. Lê Thị Minh Thư', phoneNumber: '0900000014' },
        { email: 'nurse3@gmail.com', fullName: 'ĐD. Phạm Hoàng Nam', phoneNumber: '0900000015' },
    ];
    const nurseUsers: { email: string }[] = [];
    for (const n of nurseSeeds) {
        const nu = await upsertAccount({
            email: n.email,
            passwordHash: defaultPasswordHash,
            roleCode: ACTOR_ROLE.NURSE,
            fullName: n.fullName,
            phoneNumber: n.phoneNumber,
        });
        nurseUsers.push({ email: nu.email });
    }

    // 6. Tài khoản LAB_STAFF (3 KTV) & phân công phòng CLS: Password123@
    await seedDiagnosticRooms(db);
    const allRooms = await prisma.diagnosticRoom.findMany();
    const roomByCode = new Map(allRooms.map((r) => [r.diagnosticRoomCode, r.diagnosticRoomId]));

    const labSeeds = [
        {
            email: 'lab@gmail.com',
            fullName: 'KTV. Trương Lê Danh Thái',
            phoneNumber: '0900000005',
            rooms: [{ code: 'BLOOD-LAB', isPrimary: true }],
        },
        {
            email: 'lab2@gmail.com',
            fullName: 'KTV. Nguyễn Minh Khoa',
            phoneNumber: '0900000016',
            rooms: [
                { code: 'ECG-ROOM', isPrimary: true },
                { code: 'ECHO-ROOM', isPrimary: false },
            ],
        },
        {
            email: 'lab3@gmail.com',
            fullName: 'KTV. Trần Thị Thảo Vy',
            phoneNumber: '0900000017',
            rooms: [
                { code: 'XRAY-ROOM', isPrimary: true },
                { code: 'ECHO-ROOM', isPrimary: false },
            ],
        },
    ];

    const labUsers: { email: string }[] = [];
    for (const lab of labSeeds) {
        const lu = await upsertAccount({
            email: lab.email,
            passwordHash: defaultPasswordHash,
            roleCode: ACTOR_ROLE.LAB_STAFF,
            fullName: lab.fullName,
            phoneNumber: lab.phoneNumber,
        });
        labUsers.push({ email: lu.email });

        for (const r of lab.rooms) {
            const diagnosticRoomId = roomByCode.get(r.code);
            if (!diagnosticRoomId) continue;
            await prisma.diagnosticStaffRoomAssignment.upsert({
                where: {
                    userId_diagnosticRoomId: {
                        userId: lu.userId,
                        diagnosticRoomId,
                    },
                },
                update: { isPrimary: r.isPrimary },
                create: {
                    userId: lu.userId,
                    diagnosticRoomId,
                    isPrimary: r.isPrimary,
                },
            });
        }
    }

    // 7. Tài khoản PATIENT mẫu: patient@gmail.com / Password123@
    const patientUser = await upsertAccount({
        email: 'patient@gmail.com',
        passwordHash: defaultPasswordHash,
        roleCode: ACTOR_ROLE.PATIENT,
        fullName: 'Nguyễn Quang Huy',
        phoneNumber: '0900000006',
    });

    await prisma.patient.upsert({
        where: { userId: patientUser.userId },
        update: {
            fullName: 'Nguyễn Quang Huy',
            status: 'main',
            isActive: true,
            identityVerified: true,
        },
        create: {
            userId: patientUser.userId,
            patientCode: 'BN2611030001',
            fullName: 'Nguyễn Quang Huy',
            dateOfBirth: new Date('1995-05-15'),
            gender: 'male',
            phoneNumber: '0900000006',
            email: 'patient@gmail.com',
            status: 'main',
            isActive: true,
            identityVerified: true,
        },
    });

    console.log('Seeded all accounts successfully:', {
        admin: adminUser.email,
        doctors: doctorUsers.map((d) => d.email),
        receptionist: receptionistUser.email,
        nurses: nurseUsers.map((n) => n.email),
        labs: labUsers.map((l) => l.email),
        patient: patientUser.email,
    });
}

if (require.main === module) {
    const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
    const prisma = new PrismaClient({ adapter }) as unknown as PrismaService;
    (async () => {
        await seedLabAccount(prisma);
        await seedConsentPolicies(prisma);
        await seedDiagnosticRooms(prisma);
        await seedServiceCatalog(prisma);
        await seedResultParameters(prisma);
        await seedVitalSignItems(prisma);
        await seedVitalSignThresholds(prisma);
        await seedResultParameterThresholds(prisma);
    })()
        .catch((err) => {
            console.error(err);
            process.exit(1);
        })
        .finally(async () => {
            await prisma.$disconnect();
        });
}
