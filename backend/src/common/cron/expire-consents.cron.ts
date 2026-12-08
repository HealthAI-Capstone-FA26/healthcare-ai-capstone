import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from 'prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';

const LOCK_TTL_SECONDS = 5 * 60;
const LOCK_KEY = 'expire-consents';

/**
 * Hằng ngày: consent 'active' mà policy tương ứng đã hết hiệu lực (ConsentPolicy.effectiveTo đã qua)
 * -> 'expired' (xoá mềm, giữ lịch sử chữ ký). Consent đã 'revoked' hoặc thuộc policy vô thời hạn được giữ nguyên.
 */
@Injectable()
export class ExpireConsentsCron {
  private readonly logger = new Logger(ExpireConsentsCron.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, { timeZone: 'Asia/Ho_Chi_Minh' })
  async handleCron() {
    const token = await this.redisService.acquireLock(LOCK_KEY, LOCK_TTL_SECONDS);
    if (!token) {
      this.logger.log('Bỏ qua cron hết hạn consent: instance khác đang giữ lock');
      return;
    }

    try {
      await this.run();
    } finally {
      await this.redisService.releaseLock(LOCK_KEY, token);
    }
  }

  async run(now = new Date()) {
    const result = await this.prisma.consent.updateMany({
      where: { status: 'active', policy: { effectiveTo: { lt: now } } },
      data: { status: 'expired' },
    });
    this.logger.log(`Đã chuyển ${result.count} consent sang 'expired'`);
    return { expiredCount: result.count };
  }
}
