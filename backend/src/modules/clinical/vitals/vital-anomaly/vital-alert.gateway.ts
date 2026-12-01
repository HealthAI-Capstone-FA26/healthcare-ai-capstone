import {
    WebSocketGateway,
    WebSocketServer,
    SubscribeMessage,
    MessageBody,
    ConnectedSocket,
    OnGatewayConnection,
    OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Logger, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import { AuditLogService } from '../../../platform/audit-log/audit-log.service';
import { AUDIT_ACTION, AUDIT_OUTCOME } from '../../../platform/audit-log/audit-log.constants';
import { DetectionResult } from './vital-sign-detector.interface';

export interface VitalAlertPushPayload {
    vitalSessionId: string;
    encounterId: string;
    totalObservations: number;
    abnormalCount: number;
    results: DetectionResult[];
}

/**
 * CORS: đọc từ VITAL_ALERT_CORS_ORIGINS hoặc FRONTEND_URL (phân tách dấu phẩy).
 * Production chưa cấu hình -> từ chối cross-origin (false); dev cho phép '*'.
 */
const VITAL_ALERT_CORS_ORIGIN: string[] | string | boolean = (process.env.VITAL_ALERT_CORS_ORIGINS ?? process.env.FRONTEND_URL)
    ? (process.env.VITAL_ALERT_CORS_ORIGINS ?? process.env.FRONTEND_URL)!
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean)
    : process.env.NODE_ENV === 'production'
      ? false
      : '*';

/**
 * Gateway realtime cho vital sign alerts.
 * Client (màn hình theo dõi bệnh nhân của điều dưỡng/bác sĩ) join room theo encounterId,
 * server sẽ push alert mới ngay khi detection (rule/ai) chạy xong ở background.
 *
 * Namespace riêng '/vital-alerts' để tách khỏi các socket khác trong app (nếu có).
 */
@WebSocketGateway({
    namespace: 'vital-alerts',
    cors: { origin: VITAL_ALERT_CORS_ORIGIN },
})
export class VitalAlertGateway implements OnGatewayConnection, OnGatewayDisconnect {
    private readonly logger = new Logger(VitalAlertGateway.name);

    @WebSocketServer()
    server: Server;

    constructor(
        private readonly jwtService: JwtService,
        @Optional() private readonly auditLog?: AuditLogService,
    ) {}

    async handleConnection(client: Socket) {
        const token = this.extractToken(client);
        try {
            if (!token) throw new Error('missing token');
            const payload = await this.jwtService.verifyAsync<{ sub: string }>(token);
            client.data.userId = payload.sub;
            this.logger.log(`Client connected: ${client.id} (user ${payload.sub})`);
        } catch {
            this.logger.warn(`Từ chối kết nối vital-alerts ${client.id}: token thiếu hoặc không hợp lệ`);
            client.emit('unauthorized', { message: 'Token thiếu hoặc không hợp lệ' });
            client.disconnect(true);
        }
    }

    private extractToken(client: Socket): string | null {
        const authToken: unknown = client.handshake.auth?.token;
        if (typeof authToken === 'string' && authToken) return authToken.replace(/^Bearer\s+/i, '');
        const header = client.handshake.headers.authorization;
        return typeof header === 'string' && /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '') : null;
    }

    handleDisconnect(client: Socket) {
        this.logger.log(`Client disconnected: ${client.id}`);
    }

    /**
     * Client emit 'subscribe' kèm encounterId để join room theo dõi encounter đó.
     * VD (client): socket.emit('subscribe', { encounterId: '...' })
     */
    @SubscribeMessage('subscribe')
    async handleSubscribe(
        @ConnectedSocket() client: Socket,
        @MessageBody() body: { encounterId: string },
    ) {
        const userId: string | undefined = client.data.userId;
        if (!userId) {
            await this.auditLog?.record({
                actorType: 'system',
                actorRole: 'anonymous',
                action: AUDIT_ACTION.READ,
                resourceType: 'vital-alerts',
                resourceId: body?.encounterId ?? null,
                encounterId: body?.encounterId ?? null,
                outcome: AUDIT_OUTCOME.DENIED,
                ipAddress: client.handshake.address ?? null,
            });
            return { status: 'forbidden' };
        }

        const room = this.roomName(body.encounterId);
        await client.join(room);
        this.logger.log(`Client ${client.id} subscribed to ${room}`);
        await this.auditLog?.record({
            actorType: 'user',
            actorUserId: userId,
            action: AUDIT_ACTION.READ,
            resourceType: 'vital-alerts',
            resourceId: body.encounterId,
            encounterId: body.encounterId,
            outcome: AUDIT_OUTCOME.SUCCESS,
            ipAddress: client.handshake.address ?? null,
        });
        return { status: 'subscribed', encounterId: body.encounterId };
    }

    @SubscribeMessage('unsubscribe')
    handleUnsubscribe(
        @ConnectedSocket() client: Socket,
        @MessageBody() body: { encounterId: string },
    ) {
        const room = this.roomName(body.encounterId);
        client.leave(room);
        return { status: 'unsubscribed', encounterId: body.encounterId };
    }

    /**
     * Được gọi từ VitalSignDetectionListener sau khi orchestrator chạy xong.
     * Push tới mọi client đang subscribe encounterId tương ứng.
     */
    pushAlertUpdate(payload: VitalAlertPushPayload) {
        const room = this.roomName(payload.encounterId);
        this.server.to(room).emit('vital-alert-update', payload);
    }

    private roomName(encounterId: string): string {
        return `encounter:${encounterId}`;
    }
}
