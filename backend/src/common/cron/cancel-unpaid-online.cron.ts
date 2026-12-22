import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { PaymentService } from '../../modules/payment/payment/payment.service';
import { UNPAID_EXPIRED_CANCEL_REASON } from '../../modules/patient-flow/appointment-registration/appointment/stuck-payment.service';
import { toDateOnlyUTC } from '../constants/queue-ticket.constants';
import { AppointmentStatus } from '../utils/appointment-status.util';
import { getHospitalWallClockNow } from '../utils/hospital-clock.util';

const LOCK_TTL_SECONDS = 4 * 60;
const LOCK_KEY_PREFIX = 'cancel-unpaid-online';
export const ONLINE_APPOINTMENT_TTL_MS = 30 * 60 * 1000;

/**
 * Phase 6 — Chạy mỗi 5 phút (giờ VN): huỷ lịch online còn 'pending' khi đã quá 30 phút từ lúc tạo
 * hoặc slot đã kết thúc, chưa có ảnh chứng từ (paymentProofUrl = null) và chưa có Payment 'success'.
 *  - Appointment -> 'cancelled' với cancelReason = 'unpaid_expired' (không trả chỗ vì seatCounted = false).
 *  - Huỷ link PayOS còn pending (best-effort) và đánh Payment pending -> 'failed'; Invoice & Appointment
 *    chỉ tồn tại tối đa 30 phút (nếu không có ảnh chứng từ sẽ bị PaymentReconciliationCron xoá hẳn).
 */
@Injectable()
export class CancelUnpaidOnlineCron {
  private readonly logger = new Logger(CancelUnpaidOnlineCron.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    @Optional() private readonly paymentService?: PaymentService,
  ) {}

  @Cron('*/5 * * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async handleCron() {
    const todayStr = toDateOnlyUTC(getHospitalWallClockNow()).toISOString().slice(0, 10);
    const lockKey = `${LOCK_KEY_PREFIX}:${todayStr}`;

    const token = await this.redisService.acquireLock(lockKey, LOCK_TTL_SECONDS);
    if (!token) {
      this.logger.log(`Bỏ qua chạy cron huỷ lịch chưa trả: instance khác đang giữ lock "${lockKey}"`);
      return;
    }

    try {
      return await this.run();
    } finally {
      await this.redisService.releaseLock(lockKey, token);
    }
  }

  async run() {
    const now = getHospitalWallClockNow();
    const createdAtCutoff = new Date(Date.now() - ONLINE_APPOINTMENT_TTL_MS);

    const candidates = await this.prisma.appointment.findMany({
      where: {
        bookingChannel: 'online',
        status: AppointmentStatus.PENDING,
        seatCounted: false,
        paymentProofUrl: null,
        OR: [
          { slot: { slotEndTime: { lte: now } } },
          { createdAt: { lte: createdAtCutoff } },
        ],
        invoices: { none: { payments: { some: { status: 'success' } } } },
      },
      select: { appointmentId: true, appointmentCode: true },
    });

    let cancelledCount = 0;

    for (const appt of candidates) {
      try {
        if (this.paymentService) {
          await this.paymentService.cancelPendingLinksForAppointment(appt.appointmentId);
        } else {
          await this.prisma.payment.updateMany({
            where: { invoice: { appointmentId: appt.appointmentId }, status: 'pending' },
            data: { status: 'failed' },
          });
        }

        const updated = await this.prisma.appointment.updateMany({
          where: {
            appointmentId: appt.appointmentId,
            bookingChannel: 'online',
            status: AppointmentStatus.PENDING,
            seatCounted: false,
            paymentProofUrl: null,
            invoices: { none: { payments: { some: { status: 'success' } } } },
          },
          data: {
            status: AppointmentStatus.CANCELLED,
            cancelledAt: new Date(),
            cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
          },
        });

        cancelledCount += updated.count;
      } catch (err) {
        this.logger.warn(
          `Không huỷ được lịch online quá hạn ${appt.appointmentCode}: ${(err as Error).message}`,
        );
      }
    }

    if (cancelledCount > 0) {
      this.logger.log(`Đã huỷ ${cancelledCount} lịch online chưa thanh toán đã hết slot`);
    }

    return { cancelledCount };
  }
}
