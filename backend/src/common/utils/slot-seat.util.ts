import { Prisma } from '@prisma/client';

/**
 * Giữ/trả chỗ của AppointmentSlot. Hai hàm THUẦN nhận `tx` (không phải injectable) để mọi service
 * (AppointmentService, PaymentService, QueueTicketService...) dùng chung mà không tạo vòng phụ thuộc.
 * Luôn gọi bên trong transaction của nghiệp vụ gọi nó.
 */

export interface ReservedSlotSeat {
  slotId: string;
  bookedCount: number;
  capacity: number;
  status: string;
}

interface SlotSeatRow {
  slot_id: string;
  booked_count: number;
  capacity: number;
  status: string;
}

/**
 * Giữ 1 chỗ NGUYÊN TỬ bằng đúng một câu UPDATE: tăng booked_count và chuyển 'full' khi chạm sức chứa
 * ngay trong câu lệnh, dựa trên giá trị hiện tại trong DB (không dùng số đọc trước transaction).
 * Chỉ giữ được khi slot đang 'free' và còn chỗ. Trả về null nếu slot đầy/bị khoá/không tồn tại.
 */
export async function reserveSlotSeat(
  tx: Prisma.TransactionClient,
  slotId: string,
): Promise<ReservedSlotSeat | null> {
  const rows = await tx.$queryRaw<SlotSeatRow[]>`
    UPDATE appointment_slots
    SET booked_count = booked_count + 1,
        status = CASE WHEN booked_count + 1 >= capacity THEN 'full' ELSE status END
    WHERE slot_id = ${slotId}
      AND status = 'free'
      AND booked_count < capacity
    RETURNING slot_id, booked_count, capacity, status
  `;
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    slotId: row.slot_id,
    bookedCount: Number(row.booked_count),
    capacity: Number(row.capacity),
    status: row.status,
  };
}

/**
 * Giữ 1 chỗ EXTRA (walk-in) NGUYÊN TỬ: tăng booked_count, được phép vượt capacity; chuyển 'full' khi booked_count
 * chạm/vượt capacity. Chỉ áp dụng cho slot 'free' hoặc 'full'; slot blocked/cancelled/không tồn tại -> null.
 */
export async function reserveExtraSlotSeat(
  tx: Prisma.TransactionClient,
  slotId: string,
): Promise<ReservedSlotSeat | null> {
  const rows = await tx.$queryRaw<SlotSeatRow[]>`
    UPDATE appointment_slots
    SET booked_count = booked_count + 1,
        status = CASE WHEN booked_count + 1 >= capacity THEN 'full' ELSE status END
    WHERE slot_id = ${slotId}
      AND status IN ('free', 'full')
    RETURNING slot_id, booked_count, capacity, status
  `;
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    slotId: row.slot_id,
    bookedCount: Number(row.booked_count),
    capacity: Number(row.capacity),
    status: row.status,
  };
}

/**
 * Trả 1 chỗ: giảm booked_count (không xuống dưới 0); 'full' chỉ về 'free' khi booked_count SAU khi giảm < capacity
 * (slot đang vượt capacity vì chỗ extra vẫn giữ 'full'). 'blocked' và 'cancelled' được giữ nguyên.
 * Trả về slot sau cập nhật, hoặc null nếu không có slot.
 */
export async function releaseSlotSeat(
  tx: Prisma.TransactionClient,
  slotId: string,
): Promise<ReservedSlotSeat | null> {
  const rows = await tx.$queryRaw<SlotSeatRow[]>`
    UPDATE appointment_slots
    SET booked_count = GREATEST(booked_count - 1, 0),
        status = CASE WHEN status = 'full' AND GREATEST(booked_count - 1, 0) < capacity THEN 'free' ELSE status END
    WHERE slot_id = ${slotId}
    RETURNING slot_id, booked_count, capacity, status
  `;
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    slotId: row.slot_id,
    bookedCount: Number(row.booked_count),
    capacity: Number(row.capacity),
    status: row.status,
  };
}
