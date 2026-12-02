import { QueueTicket } from '@prisma/client';

// prefix = 'A' cho appointment online (ticket được tạo lúc bệnh nhân TỚI department, không phải
// lúc đặt online). prefix = 'B' cho at_hospital (bốc số TRƯỚC, chưa có appointment; appointment walk_in
// được tạo ngầm lúc lễ tân done() — xem QueueTicketService.done).
export enum QueueTicketPrefix {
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

// Rank càng nhỏ càng được ưu tiên, áp dụng CHO CÙNG 1 prefix (urgent chỉ lên đầu nhóm của mình,
// không vượt ranh giới online/at_hospital). Riêng `emergency` xử lý riêng ở compareQueueTickets
// bên dưới vì nó vượt cả ranh giới prefix — quyết định chốt cho Câu hỏi mở #2 Phase 5.
export const QUEUE_TICKET_PRIORITY_RANK: Record<string, number> = {
  emergency: 0,
  urgent: 1,
  normal: 2,
};

// Chuẩn hoá 1 Date về mốc 00:00 UTC để so khớp với cột ticket_date (@db.Date).
export function toDateOnlyUTC(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

// appointment có thể null: ticket walk-in được cấp trước khi có appointment.
type QueueTicketWithPriority = QueueTicket & { appointment?: { priority: string } | null };

// Thứ tự hiển thị/gọi số (thuần FIFO theo mốc phút):
//  1. Khác phút (`Math.floor(issuedAt / 60_000)`): ai vào trước đứng trước, không phân biệt priority hay prefix.
//  2. Chung 1 phút: prefix `A` (online) ưu tiên trước `B` (at_hospital).
//  3. Chung 1 phút và cùng prefix: FIFO theo `issuedAt` chính xác, rồi `ticketNumber`.
export function compareQueueTickets(a: QueueTicketWithPriority, b: QueueTicketWithPriority): number {
  const timeA = a.issuedAt ? new Date(a.issuedAt).getTime() : 0;
  const timeB = b.issuedAt ? new Date(b.issuedAt).getTime() : 0;
  const minuteA = Math.floor(timeA / 60_000);
  const minuteB = Math.floor(timeB / 60_000);
  if (minuteA !== minuteB) {
    return minuteA - minuteB;
  }

  if (a.ticketPrefix !== b.ticketPrefix) {
    return a.ticketPrefix < b.ticketPrefix ? -1 : 1;
  }

  if (timeA !== timeB) {
    return timeA - timeB;
  }

  return a.ticketNumber - b.ticketNumber;
}