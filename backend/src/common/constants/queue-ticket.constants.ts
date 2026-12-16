import { QueueTicket } from '@prisma/client';

// prefix = 'B' cho at_hospital (bốc số TRƯỚC, chưa có appointment; appointment walk_in được tạo ngầm lúc
// lễ tân done() — xem QueueTicketService.done).
// prefix = 'A' (ONLINE) chỉ còn để đọc các vé cũ đã tồn tại trong DB và để AppointmentService.checkIn cũ chạy
// tới khi được viết lại ở phase 5 (sẽ xoá hẳn). Vé mới của walk-in luôn là 'B'.
export enum QueueTicketPrefix {
  /** @deprecated Không còn ưu tiên online; chỉ giữ để đọc vé cũ và cho tới khi checkIn được viết lại (phase 5). */
  ONLINE = 'A',
  AT_HOSPITAL = 'B',
}

// QueueTicket chỉ dùng để bốc số + quản lý ưu tiên gọi số, KHÔNG biểu thị "đang khám".
// waiting -> called -> done, hết. Bước khám (Encounter) là một quy trình riêng, bắt đầu SAU
// khi ticket đạt done (xem QueueTicketService.done()), không còn trạng thái `serving` trung gian.
export enum QueueTicketStatus {
  WAITING = 'waiting',
  CALLED = 'called',
  DONE = 'done',
  SKIPPED = 'skipped',
  CANCELLED = 'cancelled',
}

// Chuẩn hoá 1 Date về mốc 00:00 UTC để so khớp với cột ticket_date (@db.Date).
export function toDateOnlyUTC(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

type QueueTicketOrderable = Pick<QueueTicket, 'ticketNumber' | 'issuedAt'>;

// "Giờ vào hàng" dùng để xếp thứ tự — nhỏ hơn = đứng trước. Một nguồn duy nhất cho mọi nơi
// cần thứ tự hàng đợi (màn hình, gọi số, ước lượng thời gian chờ ở StatisticsService).
// FIFO thuần: không còn ưu tiên online, vé cũ prefix 'A' xếp theo giờ cấp như mọi vé khác.
export function queueSortTime(ticket: QueueTicketOrderable): number {
  return ticket.issuedAt ? new Date(ticket.issuedAt).getTime() : 0;
}

// Thứ tự hiển thị/gọi số: FIFO theo `issuedAt`, bằng nhau thì theo `ticketNumber`.
// Không gom theo phút (Math.floor) — cách đó khiến kết quả phụ thuộc ranh giới phút trên đồng hồ.
export function compareQueueTickets(a: QueueTicketOrderable, b: QueueTicketOrderable): number {
  const diff = queueSortTime(a) - queueSortTime(b);
  if (diff !== 0) return diff;

  return a.ticketNumber - b.ticketNumber;
}