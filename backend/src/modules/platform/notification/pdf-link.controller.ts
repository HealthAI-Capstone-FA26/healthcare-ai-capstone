import { Controller, Get, NotFoundException, Param, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { createHash } from 'crypto';
import type { Request, Response } from 'express';
import { RedisService } from '../../../redis/redis.service';
import { BUCKET_NAME, minioClient } from '../../../common/configs/upload.config';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AUDIT_ACTION, AUDIT_OUTCOME } from '../audit-log/audit-log.constants';

interface ZaloPdfRedisPayload {
  objectName: string;
  patientId?: string;
  encounterId?: string;
}

@ApiExcludeController()
@Controller('zalo-bot')
export class ZaloPdfLinkController {
  constructor(
    private readonly redis: RedisService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get('pdf/:token')
  async open(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    // Tuyệt đối không log token thô: dùng prefix sha256(token) làm resourceId
    const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 16);
    const ipAddress = req.ip ?? null;
    const rawUa = req.headers['user-agent'];
    const userAgent = (Array.isArray(rawUa) ? rawUa[0] : rawUa) ?? null;
    const rawReqId = res.getHeader('x-request-id') ?? req.headers['x-request-id'];
    const requestId = (Array.isArray(rawReqId) ? rawReqId[0] : rawReqId ? String(rawReqId) : null) || null;

    const data = await this.redis.getJson<ZaloPdfRedisPayload>(`zalo:pdf:${token}`);
    if (!data) {
      await this.auditLog.record({
        actorType: 'system',
        actorRole: 'anonymous',
        action: AUDIT_ACTION.EXPORT,
        resourceType: 'zalo-bot',
        resourceId: tokenHash,
        outcome: AUDIT_OUTCOME.ERROR,
        ipAddress,
        userAgent,
        requestId,
        changes: { reason: 'token_not_found_or_expired' },
      });
      throw new NotFoundException('Link không tồn tại hoặc đã hết hạn');
    }

    const url = await minioClient.presignedGetObject(BUCKET_NAME, data.objectName, 120);
    await this.auditLog.record({
      actorType: 'system',
      actorRole: 'anonymous',
      action: AUDIT_ACTION.EXPORT,
      resourceType: 'zalo-bot',
      resourceId: tokenHash,
      patientId: data.patientId ?? null,
      encounterId: data.encounterId ?? null,
      outcome: AUDIT_OUTCOME.SUCCESS,
      ipAddress,
      userAgent,
      requestId,
    });
    res.redirect(302, url);
  }
}
