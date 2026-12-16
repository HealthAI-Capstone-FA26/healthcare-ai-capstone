import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { toDateOnlyUTC } from '../constants/queue-ticket.constants';
import { AppointmentStatus } from '../utils/appointment-status.util';
import { CHECK_IN_GRACE_MS } from '../utils/check-in-window.util';
import { getHospitalWallClockNow } from '../utils/hospital-clock.util';

const LOCK_TTL_SECONDS = 4 * 60;
const LOCK_KEY_PREFIX = 'mark-no-show';

/**
 * Phase 6 — Chạy mỗi 5 phút (giờ VN): chuyển 'no_show' cho lịch online đã xác nhận (confirmed)
 * và lịch tái khám (follow_up, pending) khi giờ bệnh viện đã qua phút cuối của slot (slotEndTime + 1 phút).
 * Không đụng walk-in và không trả chỗ (slot đã qua).
 */
@Injectable()
export class MarkNoShowCron {
  private readonly logger = new Logger(MarkNoShowCron.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  @Cron('*/5 * * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async handleCron() {
    const todayStr = toDateOnlyUTC(getHospitalWallClockNow()).toISOString().slice(0, 10);
    const lockKey = `${LOCK_KEY_PREFIX}:${todayStr}`;

    const token = await this.redisService.acquireLock(lockKey, LOCK_TTL_SECONDS);
    if (!token) {
      this.logger.log(`Bỏ qua chạy cron no_show: instance khác đang giữ lock "${lockKey}"`);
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
    const today = toDateOnlyUTC(now);
    // Phút cuối của slot (slotEndTime + 59s) đã trôi qua khi slotEndTime <= now - 60_000.
    const slotEndedCutoff = new Date(now.getTime() - CHECK_IN_GRACE_MS);

    const onlineResult = await this.prisma.appointment.updateMany({
      where: {
        bookingChannel: 'online',
        status: AppointmentStatus.CONFIRMED,
        slot: { slotEndTime: { lte: slotEndedCutoff } },
      },
      data: { status: AppointmentStatus.NO_SHOW },
    });

    const followUpResult = await this.prisma.appointment.updateMany({
      where: {
        appointmentType: 'follow_up',
        status: AppointmentStatus.PENDING,
        OR: [
          { slot: { slotEndTime: { lte: slotEndedCutoff } } },
          { slotId: null, appointmentDate: { lt: today } },
        ],
      },
      data: { status: AppointmentStatus.NO_SHOW },
    });

    const onlineNoShowCount = onlineResult.count;
    const followUpNoShowCount = followUpResult.count;
    const totalNoShowCount = onlineNoShowCount + followUpNoShowCount;

    if (totalNoShowCount > 0) {
      this.logger.log(
        `Đã đánh no_show ${totalNoShowCount} lịch quá giờ (online=${onlineNoShowCount}, follow_up=${followUpNoShowCount})`,
      );
    }

    return { onlineNoShowCount, followUpNoShowCount, totalNoShowCount };
  }
}
