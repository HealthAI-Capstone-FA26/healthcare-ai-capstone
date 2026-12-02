import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';
import { AuditLogService } from 'src/modules/platform/audit-log/audit-log.service';
import { AUDIT_ACTION, AUDIT_OUTCOME } from 'src/modules/platform/audit-log/audit-log.constants';
import { PatientStatus, DRAFT_PATIENT_RETENTION_DAYS } from '../constants/patient-status.constants';
import { toDateOnlyUTC } from '../constants/queue-ticket.constants';
import { getHospitalWallClockNow } from '../utils/hospital-clock.util';
import { AppointmentStatus } from '../utils/appointment-status.util';

const LOCK_TTL_SECONDS = 5 * 60;
const LOCK_KEY_PREFIX = 'cleanup-draft-patients';

/**
 * Chạy hàng ngày, 2 bước tuần tự trong cùng 1 lock:
 *  - Bước A: MỌI appointment (của draft, main hoặc chưa có patientId) còn pending/confirmed mà
 *    appointmentDate < hôm qua -> đánh 'no_show' (không đụng slot, không đụng checked_in/in_progress).
 *  - Bước B: Patient status='draft' (tạo tự động từ luồng đặt lịch guest qua OTP — xem
 *    GuestAppointmentService) quá DRAFT_PATIENT_RETENTION_DAYS ngày (lưới an toàn) VÀ không còn
 *    appointment "sống" nào (appointmentDate >= hôm qua, đã có encounter, hoặc lịch tái khám) thì bị
 *    xoá cùng các Appointment còn lại (đều đã quá hạn/cancelled/no_show).
 */
@Injectable()
export class CleanupDraftPatientsCron {
  private readonly logger = new Logger(CleanupDraftPatientsCron.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    @Optional() private readonly auditLog?: AuditLogService,
  ) { }

  // Chạy lúc 01:00 sáng mỗi ngày theo múi giờ Việt Nam
  @Cron(CronExpression.EVERY_DAY_AT_1AM, { timeZone: 'Asia/Ho_Chi_Minh' })
  async handleCron() {
    const today = new Date().toISOString().slice(0, 10);
    const lockKey = `${LOCK_KEY_PREFIX}:${today}`;

    const token = await this.redisService.acquireLock(lockKey, LOCK_TTL_SECONDS);
    if (!token) {
      this.logger.log(`Bỏ qua chạy cron dọn draft patient: instance khác đang giữ lock "${lockKey}"`);
      return;
    }

    try {
      return await this.run();
    } finally {
      await this.redisService.releaseLock(lockKey, token);
    }
  }

  async run() {
    const cutoff = new Date(Date.now() - DRAFT_PATIENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);

    // Mốc ngày theo giờ bệnh viện (appointmentDate là @db.Date nên so sánh theo ngày):
    // lịch của hôm qua vẫn được giữ 1 ngày đệm, chỉ lịch < hôm qua mới coi là quá hạn.
    const today = toDateOnlyUTC(getHospitalWallClockNow());
    const expiredBefore = new Date(today.getTime() - 24 * 60 * 60 * 1000);

    // Bước A: đánh no_show cho lịch quá hạn còn pending/confirmed (áp dụng cho mọi patient, kể cả
    // patientId = null và lịch tái khám). KHÔNG đụng slot (đã qua giờ), KHÔNG đụng checked_in/in_progress.
    const noShow = await this.prisma.appointment.updateMany({
      where: {
        status: { in: [AppointmentStatus.PENDING, AppointmentStatus.CONFIRMED] },
        appointmentDate: { lt: expiredBefore },
      },
      data: { status: AppointmentStatus.NO_SHOW },
    });
    const noShowCount = noShow.count;

    // Bước B: chỉ xoá draft không còn lịch sống nào. Lịch "sống" = chưa quá hạn, hoặc đã có encounter
    // (Encounter.appointment là onDelete Cascade -> xoá sẽ mất dữ liệu lâm sàng), hoặc là lịch tái khám
    // (không bao giờ bị xoá theo draft, chỉ bị Bước A đánh no_show).
    const liveAppointmentFilter = {
      none: {
        OR: [
          { appointmentDate: { gte: expiredBefore } },
          { encounter: { isNot: null } },
          { appointmentType: 'follow_up' },
        ],
      },
    };
    const candidates = await this.prisma.patient.findMany({
      where: {
        status: PatientStatus.DRAFT,
        createdAt: { lt: cutoff },
        appointments: liveAppointmentFilter,
        suggestedAppointments: liveAppointmentFilter,
      },
      include: { appointments: true, suggestedAppointments: true },
    });

    let deletedCount = 0;
    let skippedCount = 0;

    for (const patient of candidates) {
      const appointments = [...patient.appointments, ...patient.suggestedAppointments];

      try {
        await this.prisma.$transaction(async (tx) => {
          // Xoá TỪNG appointment theo id đã load ở findMany (không deleteMany theo patientId): lịch mới
          // guest vừa đặt chen vào sẽ không bị xoá nhầm, patient.delete bị FK chặn (P2003) và rollback.
          // Không trả slot: lịch ở đây đều đã quá hạn hoặc đã cancelled/no_show.
          for (const appt of appointments) {
            await tx.appointment.delete({ where: { appointmentId: appt.appointmentId } });
          }

          await tx.patient.delete({ where: { patientId: patient.patientId } });
        });
        deletedCount++;
        await this.auditLog?.record({
          actorType: 'system',
          actorRole: 'cron',
          action: AUDIT_ACTION.DELETE,
          resourceType: 'patients',
          resourceId: patient.patientId,
          patientId: patient.patientId,
          outcome: AUDIT_OUTCOME.SUCCESS,
          changes: {
            reason: `draft_patient_expired_after_${DRAFT_PATIENT_RETENTION_DAYS}_days`,
            job: 'cleanup-draft-patients',
            deletedAppointmentCount: appointments.length,
          },
        });
      } catch (err) {
        // Còn dữ liệu khác tham chiếu tới patient (consent, allergy, medical history...) mà
        // RESTRICT FK chặn xoá -> bỏ qua, không làm crash cả job vì 1 patient lỗi.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
          this.logger.warn(
            `Bỏ qua xoá patient draft ${patient.patientId}: còn dữ liệu khác tham chiếu (FK constraint)`,
          );
          skippedCount++;
        } else {
          throw err;
        }
      }
    }

    this.logger.log(
      `Đã đánh no_show ${noShowCount} lịch quá hạn; xoá ${deletedCount} patient draft hết lịch sống (>${DRAFT_PATIENT_RETENTION_DAYS} ngày) cùng appointment, bỏ qua ${skippedCount}`,
    );
    return { noShowCount, deletedCount, skippedCount };
  }
}
