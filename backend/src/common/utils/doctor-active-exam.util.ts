import { Prisma } from '@prisma/client';
import { DoctorQueueStatus } from '../constants/doctor-queue.constants';
import { EncounterStatus } from './encounter-status.util';

/**
 * Quy tắc "mỗi bác sĩ chỉ khám 1 bệnh nhân tại 1 thời điểm".
 * Ca ĐANG CHIẾM bác sĩ = Encounter 'in_progress' VÀ DoctorQueueEntry 'in_progress'.
 * Bác sĩ được giải phóng khi: tạm dừng (entry -> 'paused'), đã chỉ định CLS (Encounter -> 'awaiting_diagnostics'...)
 * hoặc ca kết thúc.
 */
export async function lockDoctorExam(db: Prisma.TransactionClient, doctorId: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`doctor-active-exam:${doctorId}`}))`;
}

export function findOccupyingExam(db: Prisma.TransactionClient, doctorId: string, excludeEncounterId: string) {
    return db.encounter.findFirst({
        where: {
            doctorId,
            encounterId: { not: excludeEncounterId },
            status: EncounterStatus.IN_PROGRESS,
            doctorQueueEntry: { is: { status: DoctorQueueStatus.IN_PROGRESS } },
        },
        select: { encounterId: true, encounterCode: true, patient: { select: { fullName: true } } },
    });
}

/**
 * Gọi khi 1 ca quay về 'in_progress' do huỷ hết chỉ định: nếu trong lúc đó bác sĩ đã nhận ca khác thì
 * ca này chuyển sang 'paused', tránh 2 ca cùng "đang khám". Phải chạy trong transaction để khoá có tác dụng.
 */
export async function pauseIfDoctorBusy(db: Prisma.TransactionClient, encounterId: string): Promise<void> {
    const encounter = await db.encounter.findUnique({ where: { encounterId }, select: { doctorId: true } });
    if (!encounter?.doctorId) return;

    await lockDoctorExam(db, encounter.doctorId);
    if (!(await findOccupyingExam(db, encounter.doctorId, encounterId))) return;

    await db.doctorQueueEntry.updateMany({
        where: { encounterId, status: DoctorQueueStatus.IN_PROGRESS },
        data: { status: DoctorQueueStatus.PAUSED },
    });
}
