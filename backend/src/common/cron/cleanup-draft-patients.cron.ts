import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { AuditLogService } from '../../modules/platform/audit-log/audit-log.service';
import { AUDIT_ACTION, AUDIT_OUTCOME } from '../../modules/platform/audit-log/audit-log.constants';
import { PatientStatus, DRAFT_PATIENT_RETENTION_DAYS } from '../constants/patient-status.constants';
import { toDateOnlyUTC } from '../constants/queue-ticket.constants';
import { getHospitalWallClockNow } from '../utils/hospital-clock.util';
import { AppointmentStatus } from '../utils/appointment-status.util';

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_TTL_SECONDS = 5 * 60;
const LOCK_KEY_PREFIX = 'cleanup-draft-patients';

/**
 * Chạy hàng ngày lúc 01:00 (giờ VN), 2 bước tuần tự trong cùng 1 lock Redis:
 *  - Bước A: Chỉ quét lịch walk_in còn pending/confirmed mà appointmentDate < hôm qua -> đánh 'no_show'
 *    (lịch online/follow_up đã do MarkNoShowCron xử lý mỗi 5 phút).
 *  - Bước B: Dọn Patient status='draft' quá DRAFT_PATIENT_RETENTION_DAYS (7 ngày) tính từ ngày hẹn
 *    của mọi appointment của họ, chưa có tiền về (Payment 'success') và chưa có Encounter:
 *    trong 1 transaction ghi AuditLog, GIỮ LẠI các Appointment với patientId = null (và
 *    suggestedPatientId = null), xoá Payment chưa thành công + InvoiceItem + Invoice, rồi xoá Patient.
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
    const todayStr = toDateOnlyUTC(getHospitalWallClockNow()).toISOString().slice(0, 10);
    const lockKey = `${LOCK_KEY_PREFIX}:${todayStr}`;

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
    // Mọi mốc ngày/giờ đều lấy theo giờ bệnh viện (không dùng Date.now() hay new Date() trực tiếp).
    const today = toDateOnlyUTC(getHospitalWallClockNow());
    const expiredBefore = new Date(today.getTime() - DAY_MS);
    const retentionCutoff = new Date(today.getTime() - DRAFT_PATIENT_RETENTION_DAYS * DAY_MS);

    // Bước A: đánh no_show cho lịch walk_in quá hạn còn pending/confirmed (lịch online/follow_up
    // đã có MarkNoShowCron xử lý mỗi 5 phút).
    const noShow = await this.prisma.appointment.updateMany({
      where: {
        bookingChannel: 'walk_in',
        status: { in: [AppointmentStatus.PENDING, AppointmentStatus.CONFIRMED] },
        appointmentDate: { lt: expiredBefore },
      },
      data: { status: AppointmentStatus.NO_SHOW },
    });
    const noShowCount = noShow.count;

    // Bước B: chỉ xoá draft chưa có tiền về, chưa có encounter, và MỌI appointment đều đã qua ít nhất 7 ngày.
    const liveAppointmentFilter: Prisma.AppointmentListRelationFilter = {
      none: {
        OR: [
          { appointmentDate: { gte: retentionCutoff } },
          { encounter: { isNot: null } },
          { appointmentType: 'follow_up' },
          { invoices: { some: { payments: { some: { status: 'success' } } } } },
        ],
      },
    };

    const candidates = await this.prisma.patient.findMany({
      where: {
        status: PatientStatus.DRAFT,
        appointments: liveAppointmentFilter,
        suggestedAppointments: liveAppointmentFilter,
        invoices: { none: { payments: { some: { status: 'success' } } } },
        // Nếu hồ sơ draft chưa từng gắn appointment nào (trường hợp hiếm) thì vẫn phải đợi quá 7 ngày từ createdAt.
        OR: [
          { appointments: { some: {} } },
          { suggestedAppointments: { some: {} } },
          { createdAt: { lt: retentionCutoff } },
        ],
      },
      include: {
        appointments: { select: { appointmentId: true, appointmentCode: true } },
        suggestedAppointments: { select: { appointmentId: true, appointmentCode: true } },
      },
    });

    let deletedCount = 0;
    let skippedCount = 0;

    for (const patient of candidates) {
      const primaryApptIds = patient.appointments.map((a) => a.appointmentId);
      const suggestedApptIds = patient.suggestedAppointments.map((a) => a.appointmentId);
      const allApptIds = [...new Set([...primaryApptIds, ...suggestedApptIds])];
      const appointmentCodes = [
        ...new Set([
          ...patient.appointments.map((a) => a.appointmentCode),
          ...patient.suggestedAppointments.map((a) => a.appointmentCode),
        ]),
      ];

      try {
        const deleted = await this.prisma.$transaction(async (tx) => {
          const invoices = await tx.invoice.findMany({
            where: {
              OR: [
                { patientId: patient.patientId },
                ...(allApptIds.length > 0 ? [{ appointmentId: { in: allApptIds } }] : []),
              ],
            },
            select: { invoiceId: true },
          });
          const invoiceIds = invoices.map((i) => i.invoiceId);

          if (invoiceIds.length > 0) {
            const paidCount = await tx.payment.count({
              where: { invoiceId: { in: invoiceIds }, status: 'success' },
            });
            if (paidCount > 0) {
              return false;
            }
          }

          await this.auditLog?.record(
            {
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
                patientCode: patient.patientCode,
                appointmentCodes,
                unlinkedAppointmentCount: allApptIds.length,
              },
            },
            tx,
          );

          // Giữ lại Appointment để bảo toàn lịch sử đặt lịch/chứng từ và đặt patientId/suggestedPatientId = null.
          if (primaryApptIds.length > 0) {
            await tx.appointment.updateMany({
              where: { appointmentId: { in: primaryApptIds }, patientId: patient.patientId },
              data: { patientId: null },
            });
          }
          if (suggestedApptIds.length > 0) {
            await tx.appointment.updateMany({
              where: { appointmentId: { in: suggestedApptIds }, suggestedPatientId: patient.patientId },
              data: { suggestedPatientId: null },
            });
          }

          if (tx.notification?.updateMany) {
            await tx.notification.updateMany({
              where: { recipientPatientId: patient.patientId },
              data: { recipientPatientId: null },
            });
          }

          // Xoá Payment chưa thành công (PaymentGatewayTransaction tự xoá theo cascade), InvoiceItem + Invoice.
          if (invoiceIds.length > 0) {
            await tx.payment.deleteMany({
              where: { invoiceId: { in: invoiceIds }, status: { not: 'success' } },
            });
            await tx.invoiceItem.deleteMany({
              where: { invoiceId: { in: invoiceIds } },
            });
            await tx.invoice.deleteMany({
              where: { invoiceId: { in: invoiceIds } },
            });
          }

          await tx.patient.delete({ where: { patientId: patient.patientId } });
          return true;
        });

        if (deleted) {
          deletedCount++;
        } else {
          skippedCount++;
        }
      } catch (err) {
        // Còn dữ liệu khác tham chiếu tới patient (consent, allergy, medical history...) mà
        // RESTRICT FK chặn xoá -> rollback transaction và bỏ qua, không làm crash cả job.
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
      `Đã đánh no_show ${noShowCount} lịch walk_in quá hạn; xoá ${deletedCount} patient draft (giữ lại appointment, >${DRAFT_PATIENT_RETENTION_DAYS} ngày), bỏ qua ${skippedCount}`,
    );
    return { noShowCount, deletedCount, skippedCount };
  }
}
