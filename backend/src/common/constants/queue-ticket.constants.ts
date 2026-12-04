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

// Ưu tiên online KHÔNG tuyệt đối: vé online (prefix A) được tính như thể đã vào hàng sớm hơn thực tế
// ONLINE_PRIORITY_BONUS_MS. Hệ quả: A đến sau B tối đa 15 phút vẫn được gọi trước B, còn B đã chờ
// lâu hơn 15 phút thì A mới đến không chen lên được (chống bỏ đói vé at_hospital).
// Muốn FIFO thuần: đặt = 0. Muốn ưu tiên online mạnh hơn: tăng giá trị này.
// urgent/emergency nằm ngoài phạm vi nên KHÔNG có rank theo priority ở đây.
export const ONLINE_PRIORITY_BONUS_MS = 15 * 60_000;

// Chuẩn hoá 1 Date về mốc 00:00 UTC để so khớp với cột ticket_date (@db.Date).
export function toDateOnlyUTC(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

type QueueTicketOrderable = Pick<QueueTicket, 'ticketPrefix' | 'ticketNumber' | 'issuedAt'>;

// "Giờ vào hàng hiệu lực" dùng để xếp thứ tự — nhỏ hơn = đứng trước. Một nguồn duy nhất cho mọi nơi
// cần thứ tự hàng đợi (màn hình, gọi số, ước lượng thời gian chờ ở StatisticsService).
export function queueSortTime(ticket: QueueTicketOrderable): number {
  const issued = ticket.issuedAt ? new Date(ticket.issuedAt).getTime() : 0;
  return ticket.ticketPrefix === QueueTicketPrefix.ONLINE ? issued - ONLINE_PRIORITY_BONUS_MS : issued;
}

// Thứ tự hiển thị/gọi số:
//  1. Giờ vào hàng hiệu lực (queueSortTime): online được cộng bonus, at_hospital giữ nguyên giờ thật.
//  2. Bằng nhau: prefix `A` (online) trước `B`.
//  3. Vẫn bằng: `ticketNumber`.
// Không còn gom theo phút (Math.floor) — cách cũ khiến kết quả phụ thuộc ranh giới phút trên đồng hồ.
export function compareQueueTickets(a: QueueTicketOrderable, b: QueueTicketOrderable): number {
  const diff = queueSortTime(a) - queueSortTime(b);
  if (diff !== 0) return diff;

  if (a.ticketPrefix !== b.ticketPrefix) {
    return a.ticketPrefix === QueueTicketPrefix.ONLINE ? -1 : 1;
  }

  return a.ticketNumber - b.ticketNumber;
}