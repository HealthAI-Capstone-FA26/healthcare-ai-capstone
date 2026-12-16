import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Token ký HMAC (không lưu DB) cho guest: tạo lại QR (phase 3) và upload chứng từ (phase 4).
 * `expiresAt` dùng giờ bệnh viện dạng "UTC giả" (cùng hệ với slotStartTime).
 */
export const GUEST_TOKEN_SECRET_ENV = 'GUEST_APPOINTMENT_TOKEN_SECRET';

const hmac = (payload: string, secret: string) =>
  createHmac('sha256', secret).update(payload).digest('base64url');

export function signGuestToken(appointmentId: string, expiresAt: Date, secret: string): string {
  const payload = Buffer.from(JSON.stringify({ a: appointmentId, e: expiresAt.getTime() })).toString('base64url');
  return `${payload}.${hmac(payload, secret)}`;
}

/** Trả về appointmentId; null nếu sai chữ ký, sai định dạng hoặc hết hạn. */
export function verifyGuestToken(token: string, now: Date, secret: string): string | null {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(hmac(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  return now.getTime() <= data.e ? data.a : null;
}
