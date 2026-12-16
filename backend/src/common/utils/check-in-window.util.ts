import { toDateOnlyUTC } from '../constants/queue-ticket.constants';

/**
 * Luật giờ check-in (giờ bệnh viện \"UTC giả\", so sánh bằng getHospitalWallClockNow()):
 *  - trước giờ bắt đầu slot            -> 'too_early' (từ chối)
 *  - từ đầu slot tới hết PHÚT CUỐI     -> 'ok'        (slot 09:30–11:30 thì tới hết 11:30:59)
 *  - từ phút kế tiếp (11:31:00)        -> 'late'      (lưu no_show rồi báo lễ tân)
 * Hàm THUẦN để test dễ và dùng chung (check-in, cron no_show).
 */
export type CheckInWindow = 'too_early' | 'ok' | 'late';

export const CHECK_IN_GRACE_MS = 60_000; // hết phút cuối của slot

export function evaluateCheckInWindow(
  appointment: { appointmentDate: Date },
  slot: { slotStartTime: Date; slotEndTime: Date } | null | undefined,
  now: Date,
): CheckInWindow {
  if (slot) {
    if (now.getTime() < slot.slotStartTime.getTime()) return 'too_early';
    if (now.getTime() < slot.slotEndTime.getTime() + CHECK_IN_GRACE_MS) return 'ok';
    return 'late';
  }
  // Lịch không gắn slot (ví dụ tái khám đổi theo ngày): chỉ so theo NGÀY hẹn.
  const today = toDateOnlyUTC(now).getTime();
  const day = toDateOnlyUTC(appointment.appointmentDate).getTime();
  if (day > today) return 'too_early';
  return day === today ? 'ok' : 'late';
}
