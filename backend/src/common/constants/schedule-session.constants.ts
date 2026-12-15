export enum ScheduleSession {
  MORNING = 'morning',
  AFTERNOON = 'afternoon',
  EVENING = 'evening',
}

export interface SessionDefault {
  startTime: string; // HH:mm
  endTime: string; // HH:mm
}

// Giờ mặc định theo từng session — dùng khi request tạo lịch không truyền rõ startTime/endTime.
// có thể chỉnh lại theo cấu hình khoa sau này.
export const SESSION_DEFAULTS: Record<ScheduleSession, SessionDefault> = {
  [ScheduleSession.MORNING]: { startTime: '07:30', endTime: '11:30' },
  [ScheduleSession.AFTERNOON]: { startTime: '11:30', endTime: '15:30' },
  [ScheduleSession.EVENING]: { startTime: '15:30', endTime: '19:30' },
};

// Mỗi slot 120 phút, sức chứa 10 -> mỗi ca 4 giờ có đúng 2 slot, cả ngày có 6 khung giờ liên tiếp.
export const DEFAULT_SLOT_DURATION_MINS = 120;
export const DEFAULT_MAX_PATIENTS_PER_SLOT = 10;

export interface DaySlotWindow {
  session: ScheduleSession;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
}

// Cộng phút vào mốc "HH:mm" (không vượt quá 24h vì mọi ca đều kết thúc trước 24:00).
function addMinutesToHhmm(hhmm: string, minutes: number): string {
  const [hours, mins] = hhmm.split(':').map(Number);
  const total = hours * 60 + mins + minutes;
  const hh = String(Math.floor(total / 60)).padStart(2, '0');
  const mm = String(total % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * 6 khung giờ (slot) của 1 ngày, sắp theo giờ: 07:30–09:30, 09:30–11:30, 11:30–13:30, 13:30–15:30,
 * 15:30–17:30, 17:30–19:30. Hàm thuần, dùng chung cho sinh lịch (phase 1), bốc số walk-in (phase 2)
 * và check-in (phase 5) để mọi nơi cùng một lưới giờ.
 */
export function getDaySlotWindows(
  slotDurationMins: number = DEFAULT_SLOT_DURATION_MINS,
): DaySlotWindow[] {
  const windows: DaySlotWindow[] = [];
  for (const session of Object.values(ScheduleSession)) {
    const { startTime, endTime } = SESSION_DEFAULTS[session];
    let cursor = startTime;
    while (addMinutesToHhmm(cursor, slotDurationMins) <= endTime) {
      const next = addMinutesToHhmm(cursor, slotDurationMins);
      windows.push({ session, startTime: cursor, endTime: next });
      cursor = next;
    }
  }
  return windows;
}

// Kết hợp workDate (chỉ lấy phần ngày) với giờ "HH:mm" -> Date đầy đủ theo local time.
export function combineDateAndTime(workDate: Date, hhmm: string): Date {
  const [hours, minutes] = hhmm.split(':').map(Number);
  // Dùng UTC để ngày/giờ không bị thay đổi khi server chạy ở timezone khác.
  const combined = new Date(
    Date.UTC(workDate.getUTCFullYear(), workDate.getUTCMonth(), workDate.getUTCDate(), hours, minutes, 0, 0),
  );
  return combined;
}

// Prisma field @db.Time chỉ cần 1 Date bất kỳ mang đúng giờ:phút, dùng mốc cố định 1970-01-01.
export function timeOfDay(hhmm: string): Date {
  const [hours, minutes] = hhmm.split(':').map(Number);
  // Phần ngày bị bỏ qua; chỉ giờ và phút được Prisma dùng cho kiểu Time.
  return new Date(Date.UTC(1970, 0, 1, hours, minutes, 0, 0));
}
