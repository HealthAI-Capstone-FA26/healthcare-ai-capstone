import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppointmentStatus } from './appointment-status.util';
import { getHospitalWallClockNow } from './hospital-clock.util';
import { reserveSlotSeat } from './slot-seat.util';

/**
 * Luật đặt lịch online trả trước. Hàm THUẦN (nhận tx/db) để AppointmentRegistration và Payment dùng chung
 * mà không tạo vòng phụ thuộc.
 */
export const ONLINE_BOOKING_CLOSE_MS = 60 * 60 * 1000; // đóng đặt trước giờ slot 60 phút

export interface BookableSlot {
  status: string;
  bookedCount: number;
  capacity: number;
  slotStartTime: Date;
  schedule: { status: string; doctorId: string };
}

export function assertSlotOpenForOnline(slot: BookableSlot | null, doctorId?: string | null): asserts slot {
  if (!slot || slot.status !== 'free' || slot.bookedCount >= slot.capacity) {
    throw new BadRequestException('Slot không tồn tại hoặc đã hết chỗ');
  }
  if (slot.schedule.status === 'cancelled') {
    throw new BadRequestException('Lịch làm việc của bác sĩ đã bị huỷ, vui lòng chọn khung giờ khác');
  }
  if (doctorId && slot.schedule.doctorId !== doctorId) {
    throw new BadRequestException('Slot không thuộc bác sĩ đã chọn');
  }
  if (slot.slotStartTime.getTime() - getHospitalWallClockNow().getTime() < ONLINE_BOOKING_CLOSE_MS) {
    throw new BadRequestException('Chỉ đặt lịch online trước giờ khám ít nhất 1 tiếng, vui lòng chọn khung giờ khác');
  }
}

/** Lịch online chưa được giữ chỗ (chưa trả tiền / đang chờ duyệt). */
export function isAwaitingPrepay(
  appointment: { bookingChannel: string; status: string; seatCounted: boolean } | null | undefined,
): boolean {
  return (
    !!appointment &&
    appointment.bookingChannel === 'online' &&
    !appointment.seatCounted &&
    [AppointmentStatus.PENDING, AppointmentStatus.CANCELLED].includes(appointment.status as AppointmentStatus)
  );
}

/** Chặn các đường thu tiền tay cũ: chúng ghi tiền mà không giữ chỗ. */
export async function assertNotAwaitingPrepay(
  db: Prisma.TransactionClient,
  appointmentId: string | null | undefined,
): Promise<void> {
  if (!appointmentId) return;
  const appointment = await db.appointment.findUnique({
    where: { appointmentId },
    select: { bookingChannel: true, status: true, seatCounted: true },
  });
  if (isAwaitingPrepay(appointment)) {
    throw new BadRequestException(
      'Lịch online chưa giữ chỗ: chỉ xác nhận qua thanh toán PayOS hoặc API xử lý thanh toán kẹt',
    );
  }
}

/**
 * Tiền đã về -> giữ chỗ + 'confirmed', chạy CÙNG transaction ghi Payment success.
 * CAS trên (pending, seatCounted=false) khoá dòng appointment nên webhook trùng không tăng bookedCount 2 lần.
 * Trả null nếu không phải lịch online đang chờ, hoặc slot đã đầy/đã qua (lịch giữ 'pending' chờ lễ tân).
 */
export async function confirmPrepaidAppointment(tx: Prisma.TransactionClient, invoiceId: string) {
  const invoice = await tx.invoice.findUnique({ where: { invoiceId }, select: { appointmentId: true } });
  const appointmentId = invoice?.appointmentId;
  if (!appointmentId) return null;

  const claimed = await tx.appointment.updateMany({
    where: { appointmentId, bookingChannel: 'online', status: AppointmentStatus.PENDING, seatCounted: false },
    data: { status: AppointmentStatus.CONFIRMED, seatCounted: true },
  });
  if (claimed.count === 0) return null;

  const appointment = await tx.appointment.findUnique({
    where: { appointmentId },
    select: { slotId: true, slot: { select: { slotEndTime: true, schedule: { select: { status: true } } } } },
  });
  const slot = appointment?.slot;
  // Còn tới hết phút cuối của slot thì vẫn nhận tiền và giữ chỗ.
  const usable =
    !!slot &&
    slot.schedule.status !== 'cancelled' &&
    getHospitalWallClockNow().getTime() < slot.slotEndTime.getTime() + 60_000;
  const reserved = usable ? await reserveSlotSeat(tx, appointment!.slotId!) : null;

  if (!reserved) {
    await tx.appointment.update({
      where: { appointmentId },
      data: { status: AppointmentStatus.PENDING, seatCounted: false },
    });
    return null;
  }
  return { appointmentId, slotId: reserved.slotId, slotFull: reserved.status === 'full' };
}
