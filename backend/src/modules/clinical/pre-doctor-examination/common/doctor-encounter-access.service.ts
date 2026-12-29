import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Encounter, Prisma } from '@prisma/client';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { ActorRoleService } from '../../../identity-access/user/actor-role.service';
import { DoctorService } from '../../../identity-access/doctor/doctor.service';
import { ACTOR_ROLE } from '../../../../common/constants/actor-role.constant';
import { EncounterStatus } from '../../../../common/utils/encounter-status.util';
import { AppointmentStatus } from '../../../../common/utils/appointment-status.util';
import { DoctorQueueStatus } from '../../../../common/constants/doctor-queue.constants';
import { assertEncounterStatusIn } from './encounter-status.guard';
import { findOccupyingExam, lockDoctorExam } from '../../../../common/utils/doctor-active-exam.util';

/**
 * Điểm kiểm soát DUY NHẤT cho mọi thao tác GHI của bác sĩ trong SE02 (khám lâm sàng, chẩn đoán, chỉ định):
 *   1. actorRole phải là DOCTOR và có hồ sơ Doctor;
 *   2. Encounter tồn tại và đang ở trạng thái cho phép;
 *   3. đúng bác sĩ phụ trách (Encounter.doctorId do routing gán) — bác sĩ khác không được ghi đè hồ sơ.
 * Đồng thời gom logic "bắt đầu khám" (waiting_for_doctor -> in_progress + đồng bộ DoctorQueueEntry & Appointment).
 */
@Injectable()
export class DoctorEncounterAccessService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly actorRoleService: ActorRoleService,
        private readonly doctorService: DoctorService,
    ) { }

    async prepareWrite(encounterId: string, userId: string, allowedStatuses: string[], action: string) {
        await this.actorRoleService.assertActorRole(userId, [ACTOR_ROLE.DOCTOR]);
        const doctor = await this.doctorService.findByUserId(userId);

        const encounter = await this.prisma.encounter.findUnique({ where: { encounterId } });
        if (!encounter) {
            throw new NotFoundException(`Không tìm thấy lượt khám ${encounterId}`);
        }
        assertEncounterStatusIn(encounter.status, allowedStatuses, action);
        this.assertOwnedBy(encounter, doctor.doctorId);

        return { doctor, encounter };
    }

    assertOwnedBy(encounter: Pick<Encounter, 'doctorId' | 'encounterId'>, doctorId: string): void {
        if (encounter.doctorId && encounter.doctorId !== doctorId) {
            throw new ForbiddenException('Lượt khám này thuộc bác sĩ khác phụ trách, bạn không thể ghi nhận/chỉnh sửa.');
        }
    }

    /**
     * Bác sĩ bắt đầu khám (hoặc tiếp tục ca đang tạm dừng). Ném 409 nếu bác sĩ đang khám ca khác. Idempotent và an toàn khi 2 request đồng thời (updateMany có điều kiện status):
     *  - Encounter waiting_for_doctor -> in_progress; gán doctorId nếu còn trống;
     *  - DoctorQueueEntry waiting|called|skipped -> in_progress, ghi examStartedAt; paused -> in_progress;
     *  - Appointment checked_in -> in_progress.
     * Trả về true nếu lần gọi này thực sự chuyển trạng thái Encounter.
     */
    async startExaminationIfNeeded(
        tx: Prisma.TransactionClient,
        encounter: Pick<Encounter, 'encounterId' | 'status' | 'doctorId'> & { appointmentId?: string },
        doctorId: string,
    ): Promise<boolean> {
        const { encounterId } = encounter;
        const appointmentWhere = encounter.appointmentId
            ? { appointmentId: encounter.appointmentId }
            : { encounter: { encounterId } };

        await this.claimDoctor(tx, encounter, doctorId);

        if (encounter.status !== EncounterStatus.WAITING_FOR_DOCTOR) {
            if (!encounter.doctorId) {
                await tx.encounter.updateMany({ where: { encounterId, doctorId: null }, data: { doctorId } });
            }
            if (tx.appointment?.updateMany) {
                await tx.appointment.updateMany({
                    where: { ...appointmentWhere, status: AppointmentStatus.CHECKED_IN },
                    data: { status: AppointmentStatus.IN_PROGRESS, ...(encounter.doctorId ? {} : { doctorId }) },
                });
            }
            return false;
        }

        const moved = await tx.encounter.updateMany({
            where: { encounterId, status: EncounterStatus.WAITING_FOR_DOCTOR },
            data: { status: EncounterStatus.IN_PROGRESS, ...(encounter.doctorId ? {} : { doctorId }) },
        });
        if (moved.count === 0) return false;

        await tx.doctorQueueEntry.updateMany({
            where: { encounterId, status: { in: [DoctorQueueStatus.WAITING, DoctorQueueStatus.CALLED, DoctorQueueStatus.SKIPPED] } },
            data: { status: DoctorQueueStatus.IN_PROGRESS, examStartedAt: new Date() },
        });

        if (tx.appointment?.updateMany) {
            await tx.appointment.updateMany({
                where: { ...appointmentWhere, status: AppointmentStatus.CHECKED_IN },
                data: { status: AppointmentStatus.IN_PROGRESS, ...(encounter.doctorId ? {} : { doctorId }) },
            });
        }
        return true;
    }

    /** Tạm dừng ca đang khám để bác sĩ nhận ca khác. Idempotent. */
    async pauseExamination(tx: Prisma.TransactionClient, encounterId: string, doctorId: string): Promise<boolean> {
        await lockDoctorExam(tx, doctorId);
        const { count } = await tx.doctorQueueEntry.updateMany({
            where: { encounterId, status: DoctorQueueStatus.IN_PROGRESS, encounter: { status: EncounterStatus.IN_PROGRESS } },
            data: { status: DoctorQueueStatus.PAUSED },
        });
        if (count > 0) return true;

        const entry = await tx.doctorQueueEntry.findUnique({ where: { encounterId }, select: { status: true } });
        if (entry?.status === DoctorQueueStatus.PAUSED) return false;
        throw new BadRequestException('Ca khám này không ở trạng thái đang khám nên không thể tạm dừng.');
    }

    /**
     * Chỉ kiểm tra khi thao tác làm ca này CHIẾM bác sĩ (bắt đầu mới hoặc tiếp tục sau tạm dừng).
     * Khoá theo bác sĩ để 2 request "bắt đầu khám" đồng thời ở 2 bệnh nhân không cùng lọt qua.
     */
    private async claimDoctor(
        tx: Prisma.TransactionClient,
        encounter: Pick<Encounter, 'encounterId' | 'status' | 'doctorId'>,
        doctorId: string,
    ): Promise<void> {
        const { encounterId, status } = encounter;
        if (status !== EncounterStatus.WAITING_FOR_DOCTOR && status !== EncounterStatus.IN_PROGRESS) return;

        const ownerId = encounter.doctorId ?? doctorId;
        await lockDoctorExam(tx, ownerId);

        const entry = await tx.doctorQueueEntry.findUnique({ where: { encounterId }, select: { status: true } });
        const isPaused = entry?.status === DoctorQueueStatus.PAUSED;
        if (status === EncounterStatus.IN_PROGRESS && !isPaused) return;

        const other = await findOccupyingExam(tx, ownerId, encounterId);
        if (other) {
            throw new ConflictException(
                `Bạn đang khám bệnh nhân ${other.patient.fullName} (${other.encounterCode}). ` +
                'Hãy tạm dừng khám hoặc chỉ định xét nghiệm cho bệnh nhân đó trước khi khám bệnh nhân khác.',
            );
        }
        if (isPaused) {
            await tx.doctorQueueEntry.updateMany({
                where: { encounterId, status: DoctorQueueStatus.PAUSED },
                data: { status: DoctorQueueStatus.IN_PROGRESS },
            });
        }
    }
}
