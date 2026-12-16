// Tách ra dùng chung từ queue-ticket.service.ts (Phase 1 — module3.md mục 5 BƯỚC 1): nhiều nơi
// cần "giờ hiện tại theo giờ bệnh viện" để tính ticketDate/triageQueueDate (VD: TriageQueueService
// dùng lại y hệt để tính triageQueueDate), không nên mỗi service tự định nghĩa 1 bản riêng.
//
// Hỗ trợ giả lập giờ khi test ở môi trường dev/test qua biến env HOSPITAL_CLOCK_OVERRIDE
// (định dạng YYYY-MM-DDTHH:mm hoặc YYYY-MM-DDTHH:mm:ss, hiểu theo giờ Việt Nam). Bị bỏ qua ở production.
export function getHospitalWallClockNow(): Date {
  const override = process.env.NODE_ENV !== 'production' ? process.env.HOSPITAL_CLOCK_OVERRIDE?.trim() : undefined;
  if (override) {
    const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(override);
    if (match) {
      const [, year, month, day, hour, minute, second] = match;
      return new Date(
        Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second ?? 0)),
      );
    }
  }

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));

  return new Date(
    Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second),
  );
}
