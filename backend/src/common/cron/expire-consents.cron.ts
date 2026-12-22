import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../../prisma/prisma.service';

@Injectable()
export class ExpireConsentsCron {
  private readonly logger = new Logger(ExpireConsentsCron.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_DAY_AT_1AM, { timeZone: 'Asia/Ho_Chi_Minh' })
  async handleCron() {
    return this.run(new Date());
  }

  async run(now: Date) {
    const result = await this.prisma.consent.updateMany({
      where: {
        status: 'active',
        expiresAt: { lte: now },
      },
      data: {
        status: 'expired',
      },
    });

    this.logger.log(`Expired ${result.count} consent records`);
    return { expiredCount: result.count };
  }
}
