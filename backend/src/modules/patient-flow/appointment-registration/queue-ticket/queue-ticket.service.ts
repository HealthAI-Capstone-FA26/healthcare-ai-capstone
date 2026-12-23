import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Appointment, Prisma, QueueTicket } from '@prisma/client';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RedisService } from '../../../../redis/redis.service';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import {
  compareQueueTickets,
  QueueTicketPrefix,
  QueueTicketStatus,
  toDateOnlyUTC,
} from '../../../../common/constants/queue-ticket.constants';
import {
  AppointmentStatus,
  isValidAppointmentTransition,
} from '../../../../common/utils/appointment-status.util';
import { combineDateWithTimeOfDay } from '../../../../common/utils/schedule-time.util';
import { generateUniqueCode } from '../../../../common/utils/code-generator.util';
import { getHospitalWallClockNow } from '../../../../common/utils/hospital-clock.util';
import { reserveExtraSlotSeat, reserveSlotSeat } from '../../../../common/utils/slot-seat.util';
import { combineDateAndTime, getDaySlotWindows } from '../../../../common/constants/schedule-session.constants';
import { AuditLogService } from '../../../platform/audit-log/audit-log.service';
import { AUDIT_ACTION } from '../../../platform/audit-log/audit-log.constants';
import { InvoiceService } from '../../../payment/invoice/invoice.service';
import { NotificationService } from '../../../platform/notification/notification.service';
import { QUEUE_TICKET_EVENT, QueueTicketEventName, QueueTicketEventPayload } from './queue-ticket.events';
import { PatientService } from '../patient/patient.service';
import { CallQueueTicketDto } from './dto/call-queue-ticket.dto';
import { ServeQueueTicketDto } from './dto/serve-queue-ticket.dto';
import { CancelQueueTicketDto } from './dto/cancel-queue-ticket.dto';
import { FindQueueTicketsQueryDto } from './dto/find-queue-tickets-query.dto';
import { AllocateExtraSlotDto } from './dto/allocate-extra-slot.dto';
import { LockExtraSlotDto } from './dto/lock-extra-slot.dto';

const WALK_IN_TICKET_RATE_LIMIT = 30;
const WALK_IN_TICKET_RATE_WINDOW_SECONDS = 60;

// Khung hiện tại đã đầy mà chỉ còn tối đa chừng này phút tới khung sau thì được bốc số của khung sau.
const NEXT_WINDOW_LOOKAHEAD_MS = 15 * 60_000;
// Vé còn "giữ chỗ" của khung: đang chờ hoặc đã được gọi nhưng chưa tiếp nhận xong (done).
const SEAT_HOLDING_TICKET_STATUSES = [QueueTicketStatus.WAITING, QueueTicketStatus.CALLED];

export interface AvailableDoctorSlot {
  doctorId: string;
  slotId: string;
  remainingSeats: number;
  doctor: { doctorCode: string; fullName: string; title: string | null };
}

export interface SlotWindowSummary {
  session: string;
  startTime: string;
  endTime: string;
  slotStartTime: Date;
  slotEndTime: Date;
  activeDoctorCount: number;
  totalCapacity: number;
  totalBooked: number;
  onlineCount: number;
  followUpCount: number;
  walkInCount: number;
  walkInHoldingCount: number;
  extraAllocated: number;
  extraLocked: boolean;
  extraCount: number;
  extraRemaining: number;
  remainingSeats: number;
}

export interface DailySlotSummary {
  date: string;
  extra: {
    capacity: number;
    blocked: boolean;
    allocated: number;
    unallocated: number;
    used: number;
    remaining: number;
  };
  totals: {
    totalCapacity: number;
    onlineCount: number;
    followUpCount: number;
    walkInCount: number;
    extraCount: number;
    remainingSeats: number;
  };
  slots: SlotWindowSummary[];
}

@Injectable()
export class QueueTicketService {
  private readonly logger = new Logger(QueueTicketService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly patientService: PatientService, // [MỚI] tạo hồ sơ BN at-hospital ngay lúc done()
    private readonly invoiceService: InvoiceService, // lập hoá đơn phí khám trước khi tạo encounter
    private readonly eventEmitter: EventEmitter2, // đẩy realtime tới màn hình hiển thị hàng đợi (QueueTicketGateway)
    private readonly notificationService: NotificationService, // thông báo 'queue_called' đa kênh cho bệnh nhân
    @Optional() private readonly redis?: RedisService, // rate-limit endpoint public kiosk bốc số
    @Optional() private readonly auditLogService?: AuditLogService, // ghi lý do huỷ/bỏ số vé
  ) { }

  private ticketLabel(ticket: Pick<QueueTicket, 'ticketPrefix' | 'ticketNumber'>): string {
    return `${ticket.ticketPrefix}${String(ticket.ticketNumber).padStart(3, '0')}`;
  }

  /** Phát event realtime SAU KHI dữ liệu đã commit. Lỗi ở đây không bao giờ được làm hỏng nghiệp vụ gọi số. */
  private async emitQueueEvent(name: QueueTicketEventName, ticket: QueueTicket): Promise<void> {
    try {
      const waitingCount = await this.prisma.queueTicket.count({
        where: { ticketDate: ticket.ticketDate, status: QueueTicketStatus.WAITING },
      });
      const payload: QueueTicketEventPayload = {
        ticketId: ticket.ticketId,
        ticketLabel: this.ticketLabel(ticket),
        ticketPrefix: ticket.ticketPrefix,
        ticketNumber: ticket.ticketNumber,
        ticketDate: ticket.ticketDate.toISOString().slice(0, 10),
        status: ticket.status,
        counterNumber: ticket.counterNumber,
        calledAt: ticket.calledAt?.toISOString() ?? null,
        waitingCount,
      };
      this.eventEmitter.emit(name, payload);
    } catch {
      // best-effort: màn hình sẽ tự đồng bộ lại bằng snapshot khi subscribe.
    }
  }


  // [MỚI] Mã lịch hẹn cho appointment walk_in tạo ngầm ở done() (cùng prefix 'LH' với AppointmentService).
  // Không inject AppointmentService vì nó đã inject QueueTicketService -> vòng phụ thuộc.
  private generateAppointmentCode(): Promise<string> {
    return generateUniqueCode('LH', async (code) => {
      const existing = await this.prisma.appointment.findUnique({ where: { appointmentCode: code } });
      return Boolean(existing);
    });
  }

  // [MỚI] Bốc số at-hospital (prefix B): bệnh nhân chưa có hồ sơ/appointment gì cả, ticket giữ chỗ trong
  // KHUNG GIỜ (slot 120 phút) và trong hàng đợi (appointmentId = null). Appointment walk_in + patient được tạo
  // ngầm ở done().
  //
  // Quyết định theo khung giờ bệnh viện lúc bốc (so sánh bằng getHospitalWallClockNow, KHÔNG dùng new Date()):
  //  1. Khung hiện tại còn chỗ                                   -> cấp số của khung hiện tại.
  //  2. Khung hiện tại đầy, còn <= 15 phút tới khung sau, khung sau còn chỗ -> cấp số của khung sau.
  //  3. Còn lại (đầy, ngoài giờ làm việc, khung sau cũng đầy, quá 15 phút...) -> từ chối.
  // Chỗ còn của khung = tổng (capacity - bookedCount) các slot active - số vé đang chờ/đã gọi của khung đó.
  async issueWalkInTicket(clientIp?: string): Promise<QueueTicket & { slotEndTime: Date }> {
    await this.enforceWalkInRateLimit(clientIp);
    const { ticket, slotEndTime } = await this.prisma.$transaction(async (tx) => {
      const now = getHospitalWallClockNow();
      const ticketDate = toDateOnlyUTC(now);

      // Khoá theo NGÀY để quyết định + cấp số là một bước nguyên tử: nhiều người bốc đồng thời khi chỉ còn
      // 1 chỗ thì chỉ 1 người được cấp, người sau thấy khung đã đầy (pg_advisory_xact_lock tự nhả khi kết thúc tx).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`queue-walk-in-slot:${ticketDate.toISOString().slice(0, 10)}`}))`;

      const windows = getDaySlotWindows().map((w) => ({
        start: combineDateAndTime(ticketDate, w.startTime),
        end: combineDateAndTime(ticketDate, w.endTime),
      }));
      const nowMs = now.getTime();
      const currentIndex = windows.findIndex((w) => nowMs >= w.start.getTime() && nowMs < w.end.getTime());
      if (currentIndex < 0) {
        throw new BadRequestException(
          'Hiện ngoài giờ khám (07:30–19:30) nên không thể bốc số, vui lòng quay lại trong giờ làm việc',
        );
      }

      const current = windows[currentIndex];
      let chosen = current;
      let isExtraSlot = false;
      if ((await this.countSeatsLeftInWindow(tx, ticketDate, current.start)) <= 0) {
        const next = windows[currentIndex + 1];
        const closeToNext = next && next.start.getTime() - nowMs <= NEXT_WINDOW_LOOKAHEAD_MS;
        if (next && closeToNext && (await this.countSeatsLeftInWindow(tx, ticketDate, next.start)) > 0) {
          chosen = next;
        } else if (await this.canIssueExtraTicket(tx, ticketDate, current.start)) {
          // Khung hiện tại đầy, không nhận được khung kế tiếp -> cấp vé dùng chỗ extra của khung hiện tại.
          isExtraSlot = true;
        } else {
          throw new ConflictException(
            'Khung giờ hiện tại đã hết chỗ và chưa thể nhận số của khung giờ kế tiếp, vui lòng liên hệ quầy tiếp đón',
          );
        }
      }

      const created = await this.createTicket(tx, QueueTicketPrefix.AT_HOSPITAL, null, chosen.start, isExtraSlot);
      return { ticket: created, slotEndTime: chosen.end };
    });
    await this.emitQueueEvent(QUEUE_TICKET_EVENT.ISSUED, ticket);
    return { ...ticket, slotEndTime };
  }

  // Slot "hoạt động" của 1 khung giờ: schedule chưa huỷ, slot không blocked/cancelled.
  private activeSlotWhere(slotStartTime: Date): Prisma.AppointmentSlotWhereInput {
    return {
      slotStartTime,
      status: { notIn: ['blocked', 'cancelled'] },
      schedule: { status: { not: 'cancelled' } },
    };
  }

  // Số chỗ còn của 1 khung = tổng (capacity - bookedCount) các slot active - vé đang giữ chỗ của khung đó.
  private async countSeatsLeftInWindow(
    tx: Prisma.TransactionClient,
    ticketDate: Date,
    slotStartTime: Date,
  ): Promise<number> {
    const [slots, holdingTickets] = await Promise.all([
      tx.appointmentSlot.findMany({
        where: this.activeSlotWhere(slotStartTime),
        select: { capacity: true, bookedCount: true },
      }),
      tx.queueTicket.count({
        // Vé extra không chiếm chỗ thường của khung
        where: { ticketDate, slotStartTime, isExtraSlot: false, status: { in: SEAT_HOLDING_TICKET_STATUSES } },
      }),
    ]);
    const freeSeats = slots.reduce((sum, s) => sum + Math.max(0, s.capacity - s.bookedCount), 0);
    return freeSeats - holdingTickets;
  }

  // Số chỗ extra còn lại trong ngày = max(0, k - số vé extra trong ngày). Không tính vé đã huỷ hoặc vé có
  // appointment đã huỷ (đếm trực tiếp từ queue_tickets, không có cột "đã dùng"). Gọi sau advisory lock theo ngày.
  private async countExtraSeatsLeft(tx: Prisma.TransactionClient, ticketDate: Date, capacity: number): Promise<number> {
    const used = await tx.queueTicket.count({
      where: {
        ticketDate,
        isExtraSlot: true,
        status: { not: QueueTicketStatus.CANCELLED },
        OR: [{ appointmentId: null }, { appointment: { status: { not: AppointmentStatus.CANCELLED } } }],
      },
    });
    return Math.max(0, capacity - used);
  }

  // Có được cấp vé extra không: công tắc tổng đang mở, tổng ngày còn hạn mức k, khung hiện tại ĐÃ ĐƯỢC PHÂN BỔ
  // extra slot, không bị khoá riêng, còn hạn mức của khung đó, và khung có ít nhất 1 slot active của bác sĩ active.
  private async canIssueExtraTicket(
    tx: Prisma.TransactionClient,
    ticketDate: Date,
    slotStartTime: Date,
  ): Promise<boolean> {
    const setting = await tx.securitySetting.findFirst({
      orderBy: { updatedAt: 'desc' },
      select: { extraSlotCapacity: true, extraSlotBlock: true },
    });
    if (!setting || setting.extraSlotBlock || setting.extraSlotCapacity <= 0) return false;
    if ((await this.countExtraSeatsLeft(tx, ticketDate, setting.extraSlotCapacity)) <= 0) return false;

    const allocation = await tx.extraSlotAllocation.findUnique({
      where: { workDate_slotStartTime: { workDate: ticketDate, slotStartTime } },
    });
    if (!allocation || allocation.isLocked || allocation.allocatedCount <= 0) return false;

    const usedInWindow = await tx.queueTicket.count({
      where: {
        ticketDate,
        slotStartTime,
        isExtraSlot: true,
        status: { not: QueueTicketStatus.CANCELLED },
        OR: [{ appointmentId: null }, { appointment: { status: { not: AppointmentStatus.CANCELLED } } }],
      },
    });
    if (usedInWindow >= allocation.allocatedCount) return false;

    const slots = await this.listExtraSlotsForWindow(tx, slotStartTime);
    return slots.length > 0;
  }

  private resolveDateAndWindow(date: string, startTime: string): { workDate: Date; slotStartTime: Date } {
    const parsed = new Date(date.trim());
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException('Ngày không hợp lệ, vui lòng dùng định dạng YYYY-MM-DD');
    }
    const workDate = toDateOnlyUTC(parsed);
    const validStarts = getDaySlotWindows().map((w) => w.startTime);
    if (!validStarts.includes(startTime)) {
      throw new BadRequestException(
        `Khung giờ '${startTime}' không hợp lệ. Chỉ chấp nhận: ${validStarts.join(', ')}`,
      );
    }
    return { workDate, slotStartTime: combineDateAndTime(workDate, startTime) };
  }

  // POST /queue-tickets/extra-slots/allocate — Admin phân bổ số chỗ extra cho 1 khung giờ cụ thể trong ngày,
  // đảm bảo tổng phân bổ các khung trong ngày không vượt quá security_settings.extra_slot_capacity (k).
  async allocateExtraSlot(dto: AllocateExtraSlotDto, actorUserId: string) {
    const { workDate, slotStartTime } = this.resolveDateAndWindow(dto.date, dto.startTime);
    const dateKey = workDate.toISOString().slice(0, 10);

    return this.prisma.$transaction(async (tx) => {
      // Dùng chung advisory lock theo ngày với issueWalkInTicket để không bị race khi phân bổ/bốc số đồng thời.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`queue-walk-in-slot:${dateKey}`}))`;

      const setting = await tx.securitySetting.findFirst({
        orderBy: { updatedAt: 'desc' },
        select: { extraSlotCapacity: true },
      });
      const dailyCapacity = setting?.extraSlotCapacity ?? 0;

      const existingAllocations = await tx.extraSlotAllocation.findMany({
        where: { workDate },
      });
      const allocatedOtherWindows = existingAllocations
        .filter((a) => a.slotStartTime.getTime() !== slotStartTime.getTime())
        .reduce((sum, a) => sum + a.allocatedCount, 0);

      const newTotalAllocated = allocatedOtherWindows + dto.allocatedCount;
      if (newTotalAllocated > dailyCapacity) {
        const maxForThisWindow = Math.max(0, dailyCapacity - allocatedOtherWindows);
        throw new BadRequestException(
          `Tổng số extra slot phân bổ trong ngày (${newTotalAllocated}) vượt quá hạn mức cấu hình (${dailyCapacity}). Chỉ còn tối đa ${maxForThisWindow} extra slot có thể cấp cho khung ${dto.startTime}`,
        );
      }

      const allocation = await tx.extraSlotAllocation.upsert({
        where: { workDate_slotStartTime: { workDate, slotStartTime } },
        create: {
          workDate,
          slotStartTime,
          allocatedCount: dto.allocatedCount,
          isLocked: false,
          updatedBy: actorUserId,
        },
        update: {
          allocatedCount: dto.allocatedCount,
          updatedBy: actorUserId,
        },
      });

      return {
        date: dateKey,
        startTime: dto.startTime,
        allocation,
        dailyCapacity,
        totalAllocated: newTotalAllocated,
        unallocated: Math.max(0, dailyCapacity - newTotalAllocated),
      };
    });
  }

  // PATCH /queue-tickets/extra-slots/lock — Admin khoá/mở khoá extra slot đã cấp cho 1 khung giờ (khi truyền
  // startTime) hoặc toàn bộ các khung đã cấp trong ngày (khi bỏ trống startTime). Vé đã cấp vẫn được done.
  async lockExtraSlot(dto: LockExtraSlotDto, actorUserId: string) {
    if (dto.startTime) {
      const { workDate, slotStartTime } = this.resolveDateAndWindow(dto.date, dto.startTime);
      const existing = await this.prisma.extraSlotAllocation.findUnique({
        where: { workDate_slotStartTime: { workDate, slotStartTime } },
      });
      if (!existing) {
        throw new NotFoundException(`Khung giờ ${dto.startTime} ngày ${workDate.toISOString().slice(0, 10)} chưa được phân bổ extra slot`);
      }
      return this.prisma.extraSlotAllocation.update({
        where: { allocationId: existing.allocationId },
        data: { isLocked: dto.isLocked, updatedBy: actorUserId },
      });
    }

    const parsed = new Date(dto.date.trim());
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException('Ngày không hợp lệ, vui lòng dùng định dạng YYYY-MM-DD');
    }
    const workDate = toDateOnlyUTC(parsed);
    const result = await this.prisma.extraSlotAllocation.updateMany({
      where: { workDate },
      data: { isLocked: dto.isLocked, updatedBy: actorUserId },
    });
    return {
      date: workDate.toISOString().slice(0, 10),
      isLocked: dto.isLocked,
      affectedCount: result.count,
    };
  }

  // Slot dùng được cho vé extra: free hoặc full (loại blocked/cancelled), schedule active, bác sĩ active.
  private async listExtraSlotsForWindow(
    client: Prisma.TransactionClient | PrismaService,
    slotStartTime: Date,
  ): Promise<AvailableDoctorSlot[]> {
    const slots = await client.appointmentSlot.findMany({
      where: {
        slotStartTime,
        status: { in: ['free', 'full'] },
        schedule: { status: 'active', doctor: { isActive: true } },
      },
      include: {
        schedule: {
          select: {
            doctorId: true,
            doctor: { select: { doctorCode: true, fullName: true, title: true } },
          },
        },
      },
    });
    return slots
      .map((s) => ({
        doctorId: s.schedule.doctorId,
        slotId: s.slotId,
        remainingSeats: Math.max(0, s.capacity - s.bookedCount),
        doctor: s.schedule.doctor,
      }))
      .sort((a, b) => a.doctor.doctorCode.localeCompare(b.doctor.doctorCode));
  }

  // Slot còn chỗ đúng khung giờ của vé: bác sĩ active, schedule chưa huỷ, slot free và bookedCount < capacity.
  private async listAvailableSlotsForWindow(
    client: Prisma.TransactionClient | PrismaService,
    slotStartTime: Date,
  ): Promise<AvailableDoctorSlot[]> {
    const slots = await client.appointmentSlot.findMany({
      where: {
        ...this.activeSlotWhere(slotStartTime),
        status: 'free',
        schedule: { status: 'active', doctor: { isActive: true } },
      },
      include: {
        schedule: {
          select: {
            doctorId: true,
            doctor: { select: { doctorCode: true, fullName: true, title: true } },
          },
        },
      },
    });
    return slots
      .filter((s) => s.bookedCount < s.capacity)
      .map((s) => ({
        doctorId: s.schedule.doctorId,
        slotId: s.slotId,
        remainingSeats: s.capacity - s.bookedCount,
        doctor: s.schedule.doctor,
      }))
      .sort((a, b) => a.doctor.doctorCode.localeCompare(b.doctor.doctorCode));
  }

  // GET /queue-tickets/:id/available-doctors — bác sĩ còn chỗ đúng khung giờ trên vé. Vé cũ (không có
  // slotStartTime) hoặc không có bác sĩ nào còn chỗ thì trả [].
  async getAvailableDoctors(ticketId: string): Promise<AvailableDoctorSlot[]> {
    const ticket = await this.prisma.queueTicket.findUnique({
      where: { ticketId },
      select: { slotStartTime: true, isExtraSlot: true },
    });
    if (!ticket) {
      throw new NotFoundException('Không tìm thấy số thứ tự');
    }
    if (!ticket.slotStartTime) return [];
    // Vé extra: liệt kê cả slot free và full
    if (ticket.isExtraSlot) return this.listExtraSlotsForWindow(this.prisma, ticket.slotStartTime);
    return this.listAvailableSlotsForWindow(this.prisma, ticket.slotStartTime);
  }

  // GET /queue-tickets/slot-summary?date=YYYY-MM-DD — tổng hợp số lượng online/walk-in/extra theo từng khung giờ trong ngày.
  async getSlotSummary(date?: string): Promise<DailySlotSummary> {
    let ticketDate: Date;
    if (date?.trim()) {
      const parsed = new Date(date.trim());
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException('Ngày không hợp lệ, vui lòng dùng định dạng YYYY-MM-DD');
      }
      ticketDate = toDateOnlyUTC(parsed);
    } else {
      ticketDate = toDateOnlyUTC(getHospitalWallClockNow());
    }

    const windows = getDaySlotWindows().map((w) => ({
      session: w.session,
      startTime: w.startTime,
      endTime: w.endTime,
      slotStartTime: combineDateAndTime(ticketDate, w.startTime),
      slotEndTime: combineDateAndTime(ticketDate, w.endTime),
    }));
    const windowStarts = windows.map((w) => w.slotStartTime);

    const [setting, activeSlots, tickets, allocations] = await Promise.all([
      this.prisma.securitySetting.findFirst({
        orderBy: { updatedAt: 'desc' },
        select: { extraSlotCapacity: true, extraSlotBlock: true },
      }),
      this.prisma.appointmentSlot.findMany({
        where: {
          slotStartTime: { in: windowStarts },
          status: { notIn: ['blocked', 'cancelled'] },
          schedule: { status: { not: 'cancelled' } },
        },
        select: { slotId: true, slotStartTime: true, capacity: true, bookedCount: true },
      }),
      this.prisma.queueTicket.findMany({
        where: {
          ticketDate,
          status: { not: QueueTicketStatus.CANCELLED },
          OR: [{ appointmentId: null }, { appointment: { status: { not: AppointmentStatus.CANCELLED } } }],
        },
        select: { slotStartTime: true, status: true, isExtraSlot: true },
      }),
      this.prisma.extraSlotAllocation.findMany({
        where: { workDate: ticketDate },
      }),
    ]);

    const allocationByStartMs = new Map(allocations.map((a) => [a.slotStartTime.getTime(), a]));

    const slotIds = activeSlots.map((s) => s.slotId);
    const countedAppointments =
      slotIds.length > 0
        ? await this.prisma.appointment.findMany({
            where: {
              slotId: { in: slotIds },
              seatCounted: true,
              status: { not: AppointmentStatus.CANCELLED },
            },
            select: {
              slotId: true,
              bookingChannel: true,
              queueTicket: { select: { isExtraSlot: true } },
            },
          })
        : [];

    const slotStartBySlotId = new Map(activeSlots.map((s) => [s.slotId, s.slotStartTime.getTime()]));

    const slots: SlotWindowSummary[] = windows.map((w) => {
      const startMs = w.slotStartTime.getTime();
      const winSlots = activeSlots.filter((s) => s.slotStartTime.getTime() === startMs);
      const winAppts = countedAppointments.filter((a) => a.slotId && slotStartBySlotId.get(a.slotId) === startMs);
      const winTickets = tickets.filter((t) => t.slotStartTime?.getTime() === startMs);

      const totalCapacity = winSlots.reduce((sum, s) => sum + s.capacity, 0);
      const totalBooked = winSlots.reduce((sum, s) => sum + s.bookedCount, 0);
      const freeSeats = winSlots.reduce((sum, s) => sum + Math.max(0, s.capacity - s.bookedCount), 0);

      const onlineCount = winAppts.filter((a) => a.bookingChannel === 'online').length;
      const followUpCount = winAppts.filter((a) => a.bookingChannel === 'doctor_follow_up').length;
      const walkInDoneNormal = winAppts.filter(
        (a) => a.bookingChannel === 'walk_in' && !a.queueTicket?.isExtraSlot,
      ).length;
      const walkInHoldingCount = winTickets.filter(
        (t) => !t.isExtraSlot && SEAT_HOLDING_TICKET_STATUSES.includes(t.status as QueueTicketStatus),
      ).length;
      const extraCount = winTickets.filter((t) => t.isExtraSlot).length;
      const alloc = allocationByStartMs.get(startMs);
      const extraAllocated = alloc?.allocatedCount ?? 0;
      const extraLocked = alloc?.isLocked ?? false;

      return {
        session: w.session,
        startTime: w.startTime,
        endTime: w.endTime,
        slotStartTime: w.slotStartTime,
        slotEndTime: w.slotEndTime,
        activeDoctorCount: winSlots.length,
        totalCapacity,
        totalBooked,
        onlineCount,
        followUpCount,
        walkInCount: walkInDoneNormal + walkInHoldingCount,
        walkInHoldingCount,
        extraAllocated,
        extraLocked,
        extraCount,
        extraRemaining: Math.max(0, extraAllocated - extraCount),
        remainingSeats: Math.max(0, freeSeats - walkInHoldingCount),
      };
    });

    const extraCapacity = setting?.extraSlotCapacity ?? 0;
    const extraBlocked = setting?.extraSlotBlock ?? true;
    const extraAllocatedTotal = allocations.reduce((sum, a) => sum + a.allocatedCount, 0);
    const extraUsed = tickets.filter((t) => t.isExtraSlot).length;

    return {
      date: ticketDate.toISOString().slice(0, 10),
      extra: {
        capacity: extraCapacity,
        blocked: extraBlocked,
        allocated: extraAllocatedTotal,
        unallocated: Math.max(0, extraCapacity - extraAllocatedTotal),
        used: extraUsed,
        remaining: Math.max(0, extraCapacity - extraUsed),
      },
      totals: {
        totalCapacity: slots.reduce((s, x) => s + x.totalCapacity, 0),
        onlineCount: slots.reduce((s, x) => s + x.onlineCount, 0),
        followUpCount: slots.reduce((s, x) => s + x.followUpCount, 0),
        walkInCount: slots.reduce((s, x) => s + x.walkInCount, 0),
        extraCount: slots.reduce((s, x) => s + x.extraCount, 0),
        remainingSeats: slots.reduce((s, x) => s + x.remainingSeats, 0),
      },
      slots,
    };
  }

  private async enforceWalkInRateLimit(clientIp?: string): Promise<void> {
    if (!this.redis || !clientIp) return;
    try {
      const client = this.redis.getClient();
      const key = `queue-ticket:walk-in-rl:${clientIp}`;
      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, WALK_IN_TICKET_RATE_WINDOW_SECONDS);
      }
      if (count > WALK_IN_TICKET_RATE_LIMIT) {
        throw new HttpException(
          'Bạn thao tác bốc số quá nhanh, vui lòng thử lại sau ít phút',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.warn(`Bỏ qua rate-limit bốc số do lỗi Redis: ${(err as Error)?.message}`);
    }
  }

  // Phần sinh số + chống race giữ nguyên như cũ, chỉ khác appointmentId có thể null (walk-in).
  private async createTicket(
    tx: Prisma.TransactionClient,
    prefix: QueueTicketPrefix,
    appointmentId: string | null,
    slotStartTime: Date | null = null,
    isExtraSlot = false,
  ): Promise<QueueTicket> {
    // Ticket luôn đại diện cho hàng đợi CỦA NGÀY BỆNH NHÂN THẬT SỰ CÓ MẶT tại khoa, không phải
    // ngày tạo appointment. Với at_hospital 2 mốc này trùng nhau (tạo lúc nào đến lúc đó) nên
    // trước đây dùng appointment.createdAt không lộ bug; với online thì appointment có thể được
    // TẠO/đặt trước nhiều ngày rồi mới đến, nên bắt buộc phải dùng ngày hiện tại tại đây.
    const ticketDate = toDateOnlyUTC(getHospitalWallClockNow());
    const lockKey = `queue-ticket:${prefix}:${ticketDate.toISOString().slice(0, 10)}`;

    // pg_advisory_xact_lock tự release khi transaction kết thúc (commit/rollback).
    //cái nào vào trc thì dùng trc, tạo ra 1 ổ khóa để cống race condition 
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const ticketNumber = await this.nextTicketNumber(tx, prefix, ticketDate);

      try {
        return await tx.queueTicket.create({
          data: {
            appointmentId,
            ticketPrefix: prefix,
            ticketDate,
            ticketNumber,
            status: QueueTicketStatus.WAITING,
            slotStartTime,
            isExtraSlot,
          },
        });
      } catch (error) {
        const isUniqueConflict =
          error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';// lỗi P2002 là trùng số trong prisma postgre
        if (!isUniqueConflict || attempt === 1) {// Lỗi này nếu không phải thử lại attempt=1 hoặc trùng số thì quăng lỗi ra, tránh chạy liên tụ gây nặng app
          throw error;
        }
        // Đụng unique constraint dù đã có advisory lock (hiếm) -> retry 1 lần với số mới.
      }
    }

    throw new BadRequestException('Không thể sinh số thứ tự hàng đợi, vui lòng thử lại');
  }
  //Tìm số lớn nhất để biết thứ tự cấp là bao nhiêu(ví dụ đầu ngày chưa có ai thì null --> sẽ bắt đầu từ 1)
  private async nextTicketNumber(
    tx: Prisma.TransactionClient,
    prefix: string,
    ticketDate: Date,
  ): Promise<number> {
    const agg = await tx.queueTicket.aggregate({
      where: { ticketPrefix: prefix, ticketDate },
      _max: { ticketNumber: true },
    });
    return (agg._max?.ticketNumber ?? 0) + 1;
  }

  // Chỉ cho phép `serve` với doctor đang có DoctorSchedule active, đúng khung giờ hiện tại — xem quyết định ở ServeQueueTicketDto / QueueTicketService.serve.
  private async assertDoctorOnActiveShift(doctorId: string): Promise<void> {
    const now = getHospitalWallClockNow();
    const today = toDateOnlyUTC(now);

    const schedules = await this.prisma.doctorSchedule.findMany({
      where: { doctorId, workDate: today, status: 'active' },
    });

    const isOnShift = schedules.some((schedule) => {
      const shiftStart = combineDateWithTimeOfDay(today, schedule.startTime);
      const shiftEnd = combineDateWithTimeOfDay(today, schedule.endTime);
      return now >= shiftStart && now <= shiftEnd;
    });

    if (!isOnShift) {
      throw new BadRequestException(
        'Bác sĩ không có ca làm việc (DoctorSchedule) đang active đúng khung giờ hiện tại',
      );
    }
  }

  async findById(ticketId: string) {
    const ticket = await this.prisma.queueTicket.findUnique({
      where: { ticketId },
      include: {
        appointment: {
          include: {
            patient: true,
            // Không include doctor.user: tránh lộ dữ liệu xác thực của bác sĩ ra HTTP
            doctor: true,
            slot: true,
          },
        },
      },
    });
    if (!ticket) {
      throw new NotFoundException('Không tìm thấy số thứ tự');
    }
    return ticket;
  }

  // GET /queue-tickets?date=&status= — màn hình hiển thị hàng đợi.
  async findMany(query: FindQueueTicketsQueryDto) {
    const where: Prisma.QueueTicketWhereInput = {
      status: query.status,
    };
    if (query.date) {
      where.ticketDate = toDateOnlyUTC(new Date(query.date));
    }

    const tickets = await this.prisma.queueTicket.findMany({
      where,
      include: {
        appointment: {
          include: {
            patient: true,
            // Không include doctor.user: tránh lộ dữ liệu xác thực của bác sĩ ra HTTP
            doctor: true,
            slot: true,
            encounter: {
              select: { encounterId: true, encounterCode: true },
            },
          },
        },
      },
    });

    // Sắp theo compareQueueTickets: FIFO theo giờ vào hàng, vé online được cộng bonus ưu tiên.
    return tickets.sort(compareQueueTickets);
  }

  /**
   * GET /queue-tickets/:id/assigned-nurse — tra cứu y tá triage đã được phân công cho số thứ tự.
   */
  async getAssignedNurse(ticketId: string) {
    const ticket = await this.prisma.queueTicket.findUnique({
      where: { ticketId },
      include: {
        appointment: {
          include: {
            patient: {
              select: { patientId: true, patientCode: true, fullName: true },
            },
            encounter: {
              include: {
                triageQueueEntry: {
                  include: {
                    assignedNurseUser: {
                      select: {
                        userId: true,
                        email: true,
                        profile: { select: { fullName: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Không tìm thấy số thứ tự');
    }

    const encounter = ticket.appointment?.encounter ?? null;
    const triageEntry = encounter?.triageQueueEntry ?? null;

    return {
      ticketId: ticket.ticketId,
      ticketLabel: this.ticketLabel(ticket),
      status: ticket.status,
      appointmentId: ticket.appointmentId,
      encounterId: encounter?.encounterId ?? null,
      encounterCode: encounter?.encounterCode ?? null,
      encounterStatus: encounter?.status ?? null,
      patient: ticket.appointment?.patient ?? null,
      triageAssignment: triageEntry
        ? {
          queueEntryId: triageEntry.queueEntryId,
          queueOrder: triageEntry.queueOrder,
          status: triageEntry.status,
          priority: triageEntry.priority,
          triageQueueDate: triageEntry.triageQueueDate,
          nurse: triageEntry.assignedNurseUser
            ? {
              userId: triageEntry.assignedNurseUser.userId,
              email: triageEntry.assignedNurseUser.email,
              fullName: triageEntry.assignedNurseUser.profile?.fullName ?? null,
            }
            : null,
        }
        : null,
    };
  }

  /**
   * GET /queue-tickets/:id/assigned-doctor — tra cứu bác sĩ đã được phân công cho số thứ tự
   * (ưu tiên DoctorQueueEntry.doctor; fallback về bác sĩ đã gán trên Encounter/Appointment nếu chưa điều phối).
   */
  async getAssignedDoctor(ticketId: string) {
    const ticket = await this.prisma.queueTicket.findUnique({
      where: { ticketId },
      include: {
        appointment: {
          include: {
            patient: {
              select: { patientId: true, patientCode: true, fullName: true },
            },
            doctor: {
              select: { doctorId: true, doctorCode: true, fullName: true, title: true },
            },
            encounter: {
              include: {
                doctor: {
                  select: { doctorId: true, doctorCode: true, fullName: true, title: true },
                },
                doctorQueueEntry: {
                  include: {
                    doctor: {
                      select: { doctorId: true, doctorCode: true, fullName: true, title: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Không tìm thấy số thứ tự');
    }

    const appointment = ticket.appointment;
    const encounter = appointment?.encounter ?? null;
    const doctorEntry = encounter?.doctorQueueEntry ?? null;
    const fallbackDoctor = encounter?.doctor ?? appointment?.doctor ?? null;

    return {
      ticketId: ticket.ticketId,
      ticketLabel: this.ticketLabel(ticket),
      status: ticket.status,
      appointmentId: ticket.appointmentId,
      encounterId: encounter?.encounterId ?? null,
      encounterCode: encounter?.encounterCode ?? null,
      encounterStatus: encounter?.status ?? null,
      patient: appointment?.patient ?? null,
      doctorAssignment: doctorEntry
        ? {
          queueEntryId: doctorEntry.queueEntryId,
          queueOrder: doctorEntry.queueOrder,
          status: doctorEntry.status,
          priority: doctorEntry.priority,
          intakeChannel: doctorEntry.intakeChannel,
          doctorQueueDate: doctorEntry.doctorQueueDate,
          doctor: doctorEntry.doctor,
        }
        : fallbackDoctor
          ? {
            queueEntryId: null,
            queueOrder: null,
            status: null,
            priority: appointment?.priority ?? null,
            intakeChannel: appointment?.bookingChannel === 'walk_in' ? 'walk_in' : 'online',
            doctorQueueDate: null,
            doctor: fallbackDoctor,
          }
          : null,
    };
  }

  // PATCH /queue-tickets/:id/call — chỉ reception staff.
  // Chỉ được gọi số đang đứng ĐẦU hàng đợi WAITING trong ngày (theo compareQueueTickets),
  // không cho phép dequeue nhảy cóc số ở giữa hàng đợi.
  async call(ticketId: string, dto: CallQueueTicketDto) {
    const ticket = await this.findById(ticketId);
    if (ticket.status !== QueueTicketStatus.WAITING) {
      throw new BadRequestException(`Không thể gọi số đang ở trạng thái '${ticket.status}'`);
    }

    const ticketDateKey = ticket.ticketDate
      ? new Date(ticket.ticketDate).toISOString().slice(0, 10)
      : toDateOnlyUTC(getHospitalWallClockNow()).toISOString().slice(0, 10);

    const called = await this.prisma.$transaction(async (tx) => {
      // Serialize các quầy gọi số đồng thời trong cùng ngày để giữ chặt thứ tự FIFO
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`queue-call:${ticketDateKey}`}))`;

      const head = await this.findQueueHead(tx, ticket.ticketDate);
      if (head && head.ticketId !== ticketId) {
        throw new BadRequestException(
          `Hàng đợi hoạt động theo thứ tự ưu tiên: cần gọi số đầu hàng đợi (${this.ticketLabel(head)}) trước, không thể gọi nhảy cóc`,
        );
      }

      return this.markCalled(tx, ticketId, dto.counterNumber);
    });

    await this.emitQueueEvent(QUEUE_TICKET_EVENT.CALLED, called);
    await this.notifyPatientCalled(called, ticket.appointment?.patient ?? null);
    return called;
  }

  // [MỚI] Lấy vé đứng ĐẦU hàng đợi WAITING của 1 ngày theo compareQueueTickets. Chỉ select các cột dùng
  // để xếp thứ tự (không join appointment như trước) nên nhẹ hơn khi hàng dài; chọn min O(n), không sort cả mảng.
  private async findQueueHead(tx: Prisma.TransactionClient, ticketDate: Date) {
    const waiting = await tx.queueTicket.findMany({
      where: { ticketDate, status: QueueTicketStatus.WAITING },
      select: { ticketId: true, ticketPrefix: true, ticketNumber: true, issuedAt: true },
    });
    if (waiting.length === 0) return null;
    return waiting.reduce((best, t) => (compareQueueTickets(t, best) < 0 ? t : best));
  }

  // [MỚI] waiting -> called. Guard status=WAITING ngay trong where: 2 quầy gọi cùng lúc thì request đến sau bị P2025.
  private markCalled(tx: Prisma.TransactionClient, ticketId: string, counterNumber?: string) {
    return tx.queueTicket
      .update({
        where: { ticketId, status: QueueTicketStatus.WAITING },
        data: { status: QueueTicketStatus.CALLED, calledAt: new Date(), counterNumber },
      })
      .catch((error) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new BadRequestException('Số thứ tự này vừa được gọi bởi quầy khác');
        }
        throw error;
      });
  }

  // [MỚI] PATCH /queue-tickets/call-next — quầy bấm "Gọi số tiếp theo", server tự chọn vé đầu hàng.
  // Không cần FE biết ticketId nên không còn lỗi "nhảy cóc" khi 2 quầy cùng bấm vào 1 vé: quầy đến sau
  // (sau khi lấy được advisory lock) sẽ nhận vé kế tiếp thay vì bị từ chối.
  async callNext(dto: CallQueueTicketDto) {
    const ticketDate = toDateOnlyUTC(getHospitalWallClockNow());
    const ticketDateKey = ticketDate.toISOString().slice(0, 10);

    const called = await this.prisma.$transaction(async (tx) => {
      // Cùng lock key với call() để 2 đường gọi số không chạy song song
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`queue-call:${ticketDateKey}`}))`;

      const head = await this.findQueueHead(tx, ticketDate);
      if (!head) {
        throw new NotFoundException('Hàng đợi hiện không có số nào đang chờ');
      }
      return this.markCalled(tx, head.ticketId, dto.counterNumber);
    });

    await this.emitQueueEvent(QUEUE_TICKET_EVENT.CALLED, called);
    // Chỉ lấy đúng 2 cột cần để gửi thông báo, không đưa hồ sơ bệnh nhân vào response/log.
    const withPatient = await this.prisma.queueTicket.findUnique({
      where: { ticketId: called.ticketId },
      select: { appointment: { select: { patient: { select: { patientId: true, userId: true } } } } },
    });
    await this.notifyPatientCalled(called, withPatient?.appointment?.patient ?? null);
    return called;
  }

  /** Thông báo "đến lượt" (SE07 queue_called). Ticket at-hospital chưa gắn bệnh nhân thì bỏ qua. Best-effort. */
  private async notifyPatientCalled(
    ticket: QueueTicket,
    patient: { patientId: string; userId: string | null } | null,
  ): Promise<void> {
    if (!patient) return;
    try {
      const counter = ticket.counterNumber ? ` tại quầy ${ticket.counterNumber}` : '';
      await this.notificationService.enqueue({
        recipient: { patientId: patient.patientId, userId: patient.userId ?? undefined },
        notificationType: 'queue_called',
        referenceType: 'queue_ticket',
        referenceId: ticket.ticketId,
        title: 'Đến lượt của bạn',
        content: `Số thứ tự ${this.ticketLabel(ticket)} đã được gọi${counter}. Vui lòng đến quầy tiếp đón.`,
      });
    } catch {
      // không để lỗi thông báo làm hỏng việc gọi số
    }
  }

  // PATCH /queue-tickets/:id/cancel — lễ tân huỷ vé (bắt buộc lý do). Chỉ vé waiting/called.
  async cancel(ticketId: string, dto: CancelQueueTicketDto, currentUser: RequestUser) {
    return this.leaveQueue(ticketId, QueueTicketStatus.CANCELLED, currentUser, dto.reason);
  }

  // PATCH /queue-tickets/:id/skip — lễ tân bỏ số (người được gọi không đến...). Chỉ vé waiting/called.
  async skip(ticketId: string, currentUser: RequestUser) {
    return this.leaveQueue(ticketId, QueueTicketStatus.SKIPPED, currentUser);
  }

  // Vé rời khỏi trạng thái giữ chỗ (waiting/called) -> chỗ của khung tự được trả vì chỗ walk-in được đếm theo
  // vé đang chờ, KHÔNG cộng vào bookedCount (vé chưa từng tăng bookedCount) nên không cần sửa slot.
  private async leaveQueue(
    ticketId: string,
    target: QueueTicketStatus.CANCELLED | QueueTicketStatus.SKIPPED,
    currentUser: RequestUser,
    reason?: string,
  ) {
    const ticket = await this.prisma.queueTicket.findUnique({ where: { ticketId } });
    if (!ticket) {
      throw new NotFoundException('Không tìm thấy số thứ tự');
    }
    if (!SEAT_HOLDING_TICKET_STATUSES.includes(ticket.status as QueueTicketStatus)) {
      throw new BadRequestException(
        `Chỉ huỷ/bỏ số được với số đang chờ hoặc đã gọi, số này đang ở trạng thái '${ticket.status}'`,
      );
    }

    // Guard trạng thái ngay trong where: thao tác đồng thời (gọi/done/huỷ) khiến request đến sau không ghi được.
    const updated = await this.prisma.queueTicket.updateMany({
      where: { ticketId, status: { in: SEAT_HOLDING_TICKET_STATUSES } },
      data: { status: target },
    });
    if (updated.count === 0) {
      throw new BadRequestException('Số thứ tự vừa được xử lý bởi thao tác khác, vui lòng tải lại danh sách');
    }

    const after = await this.prisma.queueTicket.findUniqueOrThrow({ where: { ticketId } });
    await this.auditLogService?.record({
      actorUserId: currentUser.userId,
      action: AUDIT_ACTION.UPDATE,
      resourceType: 'queue_ticket',
      resourceId: ticketId,
      accessReason: reason ?? null,
      changes: { status: { from: ticket.status, to: target } },
    });
    await this.emitQueueEvent(
      target === QueueTicketStatus.CANCELLED ? QUEUE_TICKET_EVENT.CANCELLED : QUEUE_TICKET_EVENT.SKIPPED,
      after,
    );
    return after;
  }

  // PATCH /queue-tickets/:id/done — kết thúc lượt gọi số (called -> done), tạo Appointment
  // walk_in nếu cần và lập invoice phí khám pending. Encounter chỉ được tạo sau khi invoice
  // examination fee đã paid qua API riêng.
  //
  // 2 nhánh:
  //  - Ticket đã gắn appointment (vé prefix A cũ do AppointmentService.checkIn cấp, còn tới phase 5): như cũ.
  //  - AT-HOSPITAL (ticket bốc trước, appointmentId = null): lễ tân chọn bác sĩ trong danh sách
  //    available-doctors của KHUNG GIỜ trên vé, nhập thông tin bệnh nhân (patientId có sẵn HOẶC patient mới)
  //    -> trong 1 transaction: giữ chỗ slot của bác sĩ, tạo ngầm patient (nếu mới) + appointment walk_in
  //    (có slotId, seatCounted = true), gắn vào ticket, rồi lập invoice phí khám pending.
  //    Vé cũ không có slotStartTime (tạo trước migration) đi đường cũ: không giữ chỗ, kiểm tra ca theo giờ hiện tại.
  async done(ticketId: string, dto: ServeQueueTicketDto, currentUser: RequestUser) {
    const ticket = await this.findById(ticketId);
    if (ticket.status !== QueueTicketStatus.CALLED) {
      throw new BadRequestException(`Không thể chuyển sang khám khi đang ở trạng thái '${ticket.status}'`);
    }

    const appointment = ticket.appointment;
    const isWalkIn = !appointment; // ticket at-hospital chưa gắn appointment
    // Vé walk-in mới có khung giờ -> giữ chỗ theo slot; vé cũ thì không.
    const windowStart = isWalkIn ? ticket.slotStartTime : null;

    if (isWalkIn) {
      // Nhánh at-hospital: bắt buộc có thông tin bệnh nhân để tạo appointment ngầm.
      if (!dto.patientId && !dto.patient) {
        throw new BadRequestException(
          'Cần cung cấp patientId (BN đã có hồ sơ) hoặc patient (BN mới) để tiếp nhận số thứ tự',
        );
      }
      if (dto.patientId && dto.patient) {
        throw new BadRequestException('Chỉ được cung cấp một trong patientId hoặc patient');
      }
    } else if (appointment && !appointment.patientId) {
      // Appointment ở case "matched nhưng chưa xác nhận" (guest booking) có patientId = null cho tới
      // khi lễ tân tạo hồ sơ qua POST /appointments/:id/create-patient. Chặn sớm ở đây.
      throw new BadRequestException(
        'Lịch hẹn chưa xác nhận hồ sơ bệnh nhân, vui lòng tạo/gắn hồ sơ bệnh nhân trước khi check-in',
      );
    }

    // Walk-in: lễ tân có thể chọn bác sĩ (dto.doctorId) hoặc bỏ trống (doctorId = null -> điều phối Round-Robin
    // ở doctor queue sau khi đo sinh hiệu). Ticket đã gắn appointment (đường cũ) ưu tiên bác sĩ trên appointment.
    const doctorId = appointment?.doctorId ?? dto.doctorId ?? null;

    if (doctorId) {
      const doctor = await this.prisma.doctor.findUnique({ where: { doctorId } });
      if (!doctor) {
        throw new NotFoundException('Không tìm thấy bác sĩ');
      }

      // Đường cũ (vé không có khung giờ): bác sĩ phải đang có DoctorSchedule active đúng khung giờ hiện tại.
      // Vé walk-in mới thì bác sĩ được kiểm tra theo khung giờ trên vé ở trong transaction bên dưới.
      if (!windowStart) {
        await this.assertDoctorOnActiveShift(doctorId);
      }
    }

    // Sinh mã ngoài transaction (giống cách AppointmentService làm), chỉ cần cho nhánh walk-in.
    const appointmentCode = isWalkIn ? await this.generateAppointmentCode() : null;

    const result = await this.prisma.$transaction(async (tx) => {
      let currentAppointment: Appointment | null = appointment;

      if (!currentAppointment) {
        // Walk-in có khung giờ: giữ chỗ NGUYÊN TỬ trong khung giờ trên vé trước khi tạo gì khác
        // (hết chỗ -> ném lỗi và rollback toàn bộ transaction).
        // - Nếu lễ tân chọn bác sĩ -> kiểm tra đúng bác sĩ đó còn chỗ và giữ chỗ slot của họ.
        // - Nếu không chọn bác sĩ -> tự chọn 1 slot còn chỗ nhiều nhất trong khung để giữ chỗ capacity,
        //   nhưng giữ appointment.doctorId = null để doctor queue điều phối Round-Robin.
        let reservedSlot: { slotId: string; slotStartTime: Date } | null = null;
        if (windowStart) {
          const available = ticket.isExtraSlot
            ? await this.listExtraSlotsForWindow(tx, windowStart)
            : await this.listAvailableSlotsForWindow(tx, windowStart);

          if (doctorId) {
            const target = available.find((a) => a.doctorId === doctorId);
            if (!target) {
              throw new ConflictException(
                'Bác sĩ này không còn chỗ trong khung giờ của số thứ tự, vui lòng chọn bác sĩ khác trong danh sách available-doctors hoặc huỷ số để bốc lại ở khung giờ khác',
              );
            }
            // Vé extra giữ chỗ được vượt capacity; không phụ thuộc cấu hình hiện tại (vé đã cấp vẫn được khám dù đã khoá/giảm k).
            const reserved = ticket.isExtraSlot
              ? await reserveExtraSlotSeat(tx, target.slotId)
              : await reserveSlotSeat(tx, target.slotId);
            if (!reserved) {
              throw new ConflictException(
                'Slot của bác sĩ vừa hết chỗ, vui lòng chọn bác sĩ khác trong danh sách available-doctors hoặc huỷ số để bốc lại ở khung giờ khác',
              );
            }
            reservedSlot = { slotId: target.slotId, slotStartTime: windowStart };
          } else {
            const candidates = [...available].sort((a, b) => b.remainingSeats - a.remainingSeats);
            if (candidates.length === 0) {
              throw new ConflictException(
                'Không còn bác sĩ nào còn chỗ trong khung giờ của số thứ tự, vui lòng huỷ số để bốc lại ở khung giờ khác',
              );
            }
            for (const candidate of candidates) {
              const reserved = ticket.isExtraSlot
                ? await reserveExtraSlotSeat(tx, candidate.slotId)
                : await reserveSlotSeat(tx, candidate.slotId);
              if (reserved) {
                reservedSlot = { slotId: candidate.slotId, slotStartTime: windowStart };
                break;
              }
            }
            if (!reservedSlot) {
              throw new ConflictException(
                'Các slot trong khung giờ của số thứ tự vừa hết chỗ, vui lòng huỷ số để bốc lại ở khung giờ khác',
              );
            }
          }
        }

        // [MỚI] Tạo ngầm patient (nếu là BN mới) + appointment walk_in trong cùng transaction với done.
        let patientId = dto.patientId;
        if (patientId) {
          const existing = await tx.patient.findUnique({ where: { patientId } });
          if (!existing) {
            throw new NotFoundException('Không tìm thấy hồ sơ bệnh nhân');
          }
        } else {
          // Walk-in mới: tạo hồ sơ status='draft'. Chỉ được chuyển sang 'main' khi lễ tân hoàn tất
          // đăng ký (identity/chief complaint/consent/thanh toán) — xem EncounterService.completeRegistration.
          patientId = (await this.patientService.createDraftPatientRecord(dto.patient!, tx)).patientId;
        }

        currentAppointment = await tx.appointment.create({
          data: {
            appointmentCode: appointmentCode!,
            bookingChannel: 'walk_in',
            status: AppointmentStatus.PENDING,
            patientId,
            doctorId,
            slotId: reservedSlot ? reservedSlot.slotId : null,
            bookedByUserId: currentUser.userId,
            // Có slot: ngày/giờ hẹn theo slot (giờ bệnh viện "UTC giả", giống lịch online); vé cũ: ngày hôm nay, chưa có giờ.
            appointmentDate: reservedSlot
              ? toDateOnlyUTC(reservedSlot.slotStartTime)
              : toDateOnlyUTC(getHospitalWallClockNow()),
            appointmentTime: reservedSlot ? reservedSlot.slotStartTime : null,
            reasonForVisit: dto.reasonForVisit ?? dto.symptoms,
            priority: dto.priority,
            // Chỗ đã được giữ ở trên nên đánh dấu đã tính chỗ (chỉ khi thực sự có slot).
            seatCounted: Boolean(reservedSlot),
          },
        });
      }

      // called -> done: ticket hoàn tất vai trò hàng đợi/ưu tiên ngay tại đây, KHÔNG có trạng
      // thái trung gian "serving" nào cả. Guard status=CALLED ngay trong where để 2 lễ tân bấm done
      // cùng lúc thì request đến sau bị từ chối (P2025), không tạo trùng appointment/encounter.
      // appointmentId được gắn vào ticket ở đây (với walk-in là lần đầu tiên có giá trị).
      const updatedTicket = await tx.queueTicket
        .update({
          where: { ticketId, status: QueueTicketStatus.CALLED },
          data: { status: QueueTicketStatus.DONE, appointmentId: currentAppointment.appointmentId },
        })
        .catch((error) => {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
            throw new BadRequestException(
              "Số thứ tự vừa được tiếp nhận bởi thao tác khác (không còn ở trạng thái 'called')",
            );
          }
          throw error;
        });

      // Lưu mốc tiếp nhận để dùng khi tạo Encounter sau khi invoice được thanh toán.
      await tx.receptionCheckin.create({
        data: {
          appointmentId: currentAppointment.appointmentId,
          receptionStaffUserId: currentUser.userId,
          counterNumber: ticket.counterNumber,
        },
      });

      // pending -> confirmed. Appointment chỉ chuyển sang checked_in khi tạo Encounter sau thanh toán.
      let currentStatus = currentAppointment.status;
      for (const nextStatus of [AppointmentStatus.CONFIRMED]) {
        if (currentStatus === nextStatus) continue;
        if (!isValidAppointmentTransition(currentStatus, nextStatus)) {
          throw new BadRequestException(
            `Không thể chuyển Appointment từ '${currentStatus}' sang '${nextStatus}' theo transition map dùng chung`,
          );
        }
        currentStatus = nextStatus;
      }

      const updatedAppointment = await tx.appointment.update({
        where: { appointmentId: currentAppointment.appointmentId },
        data: { doctorId, status: AppointmentStatus.CONFIRMED },
      });

      return { queueTicket: updatedTicket, appointment: updatedAppointment };
    });

    let invoice: any = null;
    try {
      invoice = await this.invoiceService.generate({
        appointmentId: result.appointment.appointmentId,
      });
    } catch (error) {
      // Không làm hỏng việc tiếp nhận, nhưng PHẢI log để biết vì sao không lập được hoá đơn.
      this.logger.error(
        `Không lập được hoá đơn phí khám cho appointment ${result.appointment.appointmentId}: ${(error as Error)?.message}`,
      );
      invoice = await this.prisma.invoice.findFirst({
        where: { appointmentId: result.appointment.appointmentId, status: { not: 'cancelled' } },
        orderBy: { createdAt: 'desc' },
      });
    }

    await this.emitQueueEvent(QUEUE_TICKET_EVENT.DONE, result.queueTicket);
    return { ...result, invoice };
  }
}
