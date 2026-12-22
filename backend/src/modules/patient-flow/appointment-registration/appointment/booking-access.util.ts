import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import { GUEST_TOKEN_SECRET_ENV, signGuestToken } from '../../../../common/utils/guest-token.util';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // token sống tới 7 ngày sau giờ kết thúc slot

export function requireGuestTokenSecret(config: ConfigService): string {
  const secret = config.get<string>(GUEST_TOKEN_SECRET_ENV);
  if (!secret) {
    throw new ServiceUnavailableException(`Chưa cấu hình ${GUEST_TOKEN_SECRET_ENV}`);
  }
  return secret;
}

export function issueBookingToken(appointmentId: string, slotEndTime: Date, secret: string): string {
  return signGuestToken(appointmentId, new Date(slotEndTime.getTime() + RETENTION_MS), secret);
}

// Email nhập lúc đặt lịch giữ tạm ở Redis (không thêm cột; hồ sơ cũ không được ghi đè email).
export const bookingEmailKey = (appointmentId: string) => `booking-email:${appointmentId}`;
export const BOOKING_EMAIL_TTL_SECONDS = 45 * 24 * 60 * 60;
