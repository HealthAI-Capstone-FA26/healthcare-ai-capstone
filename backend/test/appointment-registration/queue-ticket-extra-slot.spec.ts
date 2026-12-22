import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { QueueTicketService } from '../../src/modules/patient-flow/appointment-registration/queue-ticket/queue-ticket.service';
import { releaseSlotSeat, reserveExtraSlotSeat } from '../../src/common/utils/slot-seat.util';
import { installFakeSlotSeat } from '../common/fake-slot-seat';

// Chỗ extra cho bệnh nhân walk-in: hạn mức tổng k/ngày ở security_settings, Admin phân bổ cho từng khung giờ
// (tổng phân bổ <= k) và có thể khoá/mở từng khung hoặc toàn bộ khung trong ngày. Vé đã cấp vẫn được khám.
describe('QueueTicketService — extra slot walk-in', () => {
  let service: QueueTicketService;
  let prisma: any;
  let invoiceService: any;
  let patientService: any;
  let config: { extraSlotCapacity: number; extraSlotBlock: boolean } | null;
  let extraTickets: Array<{ date: string; slotStartMs: number; cancelled: boolean }>;
  let allocations: Array<{
    allocationId: string;
    workDate: Date;
    slotStartTime: Date;
    allocatedCount: number;
    isLocked: boolean;
  }>;
  let holdingTickets: number;
  let windowRows: Record<number, any[]>;

  const doctorRow = { doctorId: 'doc-01', doctor: { doctorCode: 'BS01', fullName: 'BS Một', title: 'BS' } };
  const fullRow = { slotId: 'slot-1', capacity: 10, bookedCount: 10, status: 'full', schedule: doctorRow };
  const day = (d: number) => Date.UTC(2026, 10, d);
  const at = (d: number, hh: number, mm = 0) => new Date(Date.UTC(2026, 10, d, hh - 7, mm)); // giờ bệnh viện = UTC+7
  const staff: any = { userId: 'recep-01', permissions: [] };

  const setAllocation = (d: number, hh: number, mm: number, allocatedCount: number, isLocked = false) => {
    const workDate = new Date(day(d));
    const slotStartTime = new Date(Date.UTC(2026, 10, d, hh, mm));
    const idx = allocations.findIndex(
      (a) => a.workDate.getTime() === workDate.getTime() && a.slotStartTime.getTime() === slotStartTime.getTime(),
    );
    const row = { allocationId: `alloc-${d}-${hh}-${mm}`, workDate, slotStartTime, allocatedCount, isLocked };
    if (idx >= 0) allocations[idx] = row;
    else allocations.push(row);
  };

  beforeEach(() => {
    delete process.env.HOSPITAL_CLOCK_OVERRIDE;
    config = { extraSlotCapacity: 5, extraSlotBlock: false };
    extraTickets = [];
    allocations = [];
    // Mặc định cấp 5 extra cho khung 09:30 ngày 20 và 21 để kiểm chứng các rule theo ngày
    setAllocation(20, 9, 30, 5, false);
    setAllocation(21, 9, 30, 5, false);
    holdingTickets = 0;
    windowRows = {};
    prisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      queueTicket: {
        aggregate: jest.fn().mockResolvedValue({ _max: { ticketNumber: null } }),
        create: jest.fn(async ({ data }: any) => {
          if (data.isExtraSlot) {
            extraTickets.push({
              date: data.ticketDate.toISOString().slice(0, 10),
              slotStartMs: data.slotStartTime.getTime(),
              cancelled: false,
            });
          }
          return { ticketId: 't-1', calledAt: null, counterNumber: null, ...data };
        }),
        count: jest.fn(async ({ where }: any) => {
          if (where?.isExtraSlot === true) {
            const date = where.ticketDate.toISOString().slice(0, 10);
            const startMs = where.slotStartTime?.getTime();
            return extraTickets.filter(
              (t) => t.date === date && !t.cancelled && (startMs === undefined || t.slotStartMs === startMs),
            ).length;
          }
          return where?.slotStartTime ? holdingTickets : 0;
        }),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      extraSlotAllocation: {
        findUnique: jest.fn(async ({ where }: any) => {
          const { workDate, slotStartTime } = where.workDate_slotStartTime;
          return (
            allocations.find(
              (a) =>
                a.workDate.getTime() === workDate.getTime() &&
                a.slotStartTime.getTime() === slotStartTime.getTime(),
            ) ?? null
          );
        }),
        findMany: jest.fn(async ({ where }: any) =>
          allocations.filter((a) => a.workDate.getTime() === where.workDate.getTime()),
        ),
        upsert: jest.fn(async ({ where, create, update }: any) => {
          const { workDate, slotStartTime } = where.workDate_slotStartTime;
          const idx = allocations.findIndex(
            (a) =>
              a.workDate.getTime() === workDate.getTime() &&
              a.slotStartTime.getTime() === slotStartTime.getTime(),
          );
          if (idx >= 0) {
            allocations[idx] = { ...allocations[idx], ...update };
            return allocations[idx];
          }
          const created = { allocationId: `alloc-${allocations.length + 1}`, ...create };
          allocations.push(created);
          return created;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = allocations.findIndex((a) => a.allocationId === where.allocationId);
          allocations[idx] = { ...allocations[idx], ...data };
          return allocations[idx];
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const a of allocations) {
            if (a.workDate.getTime() === where.workDate.getTime()) {
              Object.assign(a, data);
              count += 1;
            }
          }
          return { count };
        }),
      },
      appointmentSlot: {
        findMany: jest.fn(async ({ where }: any) => windowRows[where.slotStartTime.getTime()] ?? [fullRow]),
      },
      securitySetting: { findFirst: jest.fn(async () => config) },
      appointment: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      },
      doctor: { findUnique: jest.fn().mockResolvedValue({ doctorId: 'doc-01' }) },
      patient: { findUnique: jest.fn().mockResolvedValue({ patientId: 'p' }) },
      receptionCheckin: { create: jest.fn() },
      invoice: { findFirst: jest.fn() },
    };
    patientService = { createDraftPatientRecord: jest.fn().mockResolvedValue({ patientId: 'pat-new' }) };
    invoiceService = { generate: jest.fn().mockResolvedValue({ invoiceId: 'inv-1', status: 'pending' }) };
    service = new QueueTicketService(prisma, patientService, invoiceService, { emit: jest.fn() } as any, { enqueue: jest.fn() } as any);
    jest.useFakeTimers({ now: at(20, 10, 0) }); // khung hiện tại 09:30–11:30
  });

  afterEach(() => jest.useRealTimers());

  describe('issueWalkInTicket', () => {
    it('k = 0 -> không cấp vé extra', async () => {
      config = { extraSlotCapacity: 0, extraSlotBlock: false };

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('đang khoá tổng (extraSlotBlock = true) hoặc chưa có cấu hình -> không cấp vé extra', async () => {
      config = { extraSlotCapacity: 5, extraSlotBlock: true };
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);

      config = null;
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('khung hiện tại CHƯA được phân bổ extra slot -> không cấp vé extra dù k = 5 đang mở', async () => {
      allocations = [];

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('khung được cấp 2 trong tổng k=5 -> chỉ bốc được đúng 2 vé extra ở khung đó', async () => {
      allocations = [];
      setAllocation(20, 9, 30, 2, false);

      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(extraTickets).toHaveLength(2);
    });

    it('khung hiện tại đầy, mở extra & đã phân bổ -> cấp vé is_extra_slot = true cho khung hiện tại', async () => {
      const ticket = await service.issueWalkInTicket();

      expect(prisma.queueTicket.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ isExtraSlot: true, slotStartTime: new Date(Date.UTC(2026, 10, 20, 9, 30)) }),
      });
      expect(ticket.isExtraSlot).toBe(true);
      expect(ticket.slotEndTime).toEqual(new Date(Date.UTC(2026, 10, 20, 11, 30)));
    });

    it('k=5, đã dùng 3, khoá thì không cấp thêm; mở lại thì còn đúng 2', async () => {
      const slotMs = Date.UTC(2026, 10, 20, 9, 30);
      extraTickets = Array.from({ length: 3 }, () => ({ date: '2026-11-20', slotStartMs: slotMs, cancelled: false }));

      config = { extraSlotCapacity: 5, extraSlotBlock: true };
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(extraTickets).toHaveLength(3);

      config = { extraSlotCapacity: 5, extraSlotBlock: false };
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(extraTickets).toHaveLength(5);
    });

    it('khoá riêng 1 khung (isLocked = true) thì không cấp thêm; mở lại thì cấp tiếp phần còn lại', async () => {
      allocations = [];
      setAllocation(20, 9, 30, 2, false);

      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      await service.lockExtraSlot({ date: '2026-11-20', startTime: '09:30', isLocked: true }, 'admin-1');
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);

      await service.lockExtraSlot({ date: '2026-11-20', startTime: '09:30', isLocked: false }, 'admin-1');
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
    });

    it('giảm k xuống dưới số đã dùng -> còn 0', async () => {
      const slotMs = Date.UTC(2026, 10, 20, 9, 30);
      extraTickets = Array.from({ length: 3 }, () => ({ date: '2026-11-20', slotStartMs: slotMs, cancelled: false }));
      config = { extraSlotCapacity: 2, extraSlotBlock: false };

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('hai request đồng thời khi còn 1 extra -> chỉ 1 request thành công (advisory lock theo ngày tuần tự hoá)', async () => {
      config = { extraSlotCapacity: 1, extraSlotBlock: false };
      setAllocation(20, 9, 30, 1, false);
      let lockChain: Promise<unknown> = Promise.resolve();
      prisma.$transaction.mockImplementation((cb: any) => {
        const run = lockChain.then(() => cb(prisma));
        lockChain = run.catch(() => undefined);
        return run;
      });

      const results = await Promise.allSettled([service.issueWalkInTicket(), service.issueWalkInTicket()]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(extraTickets).toHaveLength(1);
    });

    it('huỷ vé extra -> được hoàn lại 1 chỗ', async () => {
      config = { extraSlotCapacity: 1, extraSlotBlock: false };
      setAllocation(20, 9, 30, 1, false);
      await service.issueWalkInTicket();
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);

      extraTickets[0].cancelled = true;
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
    });

    it('sang ngày mới thì đếm lại từ 0', async () => {
      const slotMs = Date.UTC(2026, 10, 20, 9, 30);
      extraTickets = Array.from({ length: 5 }, () => ({ date: '2026-11-20', slotStartMs: slotMs, cancelled: false }));
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);

      jest.setSystemTime(at(21, 10, 0));
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
    });

    it('walk-in thường không đổi: khung hiện tại còn chỗ -> vé thường, không đọc cấu hình extra', async () => {
      windowRows[Date.UTC(2026, 10, 20, 9, 30)] = [{ ...fullRow, bookedCount: 4, status: 'free' }];

      const ticket = await service.issueWalkInTicket();

      expect(ticket.isExtraSlot).toBe(false);
      expect(prisma.securitySetting.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('allocateExtraSlot & lockExtraSlot', () => {
    it('phân bổ nhiều khung trong phạm vi k=5 thành công; vượt quá k bị chặn 400', async () => {
      allocations = [];
      config = { extraSlotCapacity: 5, extraSlotBlock: false };

      const r1 = await service.allocateExtraSlot({ date: '2026-11-20', startTime: '07:30', allocatedCount: 2 }, 'admin-1');
      expect(r1).toMatchObject({ dailyCapacity: 5, totalAllocated: 2, unallocated: 3 });

      const r2 = await service.allocateExtraSlot({ date: '2026-11-20', startTime: '09:30', allocatedCount: 3 }, 'admin-1');
      expect(r2).toMatchObject({ dailyCapacity: 5, totalAllocated: 5, unallocated: 0 });

      await expect(
        service.allocateExtraSlot({ date: '2026-11-20', startTime: '11:30', allocatedCount: 1 }, 'admin-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('lockExtraSlot không truyền startTime -> khoá toàn bộ các khung đã cấp trong ngày; khung chưa cấp -> 404', async () => {
      allocations = [];
      setAllocation(20, 7, 30, 2, false);
      setAllocation(20, 9, 30, 3, false);

      const res = await service.lockExtraSlot({ date: '2026-11-20', isLocked: true }, 'admin-1');
      expect(res).toEqual({ date: '2026-11-20', isLocked: true, affectedCount: 2 });
      expect(allocations.every((a) => a.isLocked)).toBe(true);

      await expect(
        service.lockExtraSlot({ date: '2026-11-20', startTime: '13:30', isLocked: true }, 'admin-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('getAvailableDoctors / done với vé extra', () => {
    const windowStart = new Date(Date.UTC(2026, 10, 20, 9, 30));
    const calledExtra = { ticketId: 't-1', status: 'called', counterNumber: 'Quầy 1', appointment: null, slotStartTime: windowStart, isExtraSlot: true };
    let seats: Record<string, any>;

    beforeEach(() => {
      jest.setSystemTime(new Date('2026-11-20T03:00:00.000Z'));
      seats = installFakeSlotSeat(prisma, { 'slot-1': { capacity: 10, bookedCount: 10, status: 'full' } });
      prisma.queueTicket.update.mockImplementation(async ({ data }: any) => ({ ticketId: 't-1', ticketPrefix: 'B', ticketNumber: 1, ticketDate: new Date('2026-11-20'), calledAt: null, counterNumber: 'Quầy 1', ...data }));
      prisma.appointment.create.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-new', ...data }));
      prisma.appointment.update.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-new', ...data }));
    });

    it('done vé extra: giữ chỗ vượt capacity (11/10, vẫn full) dù admin đã khoá và k = 0', async () => {
      config = { extraSlotCapacity: 0, extraSlotBlock: true };
      setAllocation(20, 9, 30, 2, true);
      prisma.queueTicket.findUnique.mockResolvedValue(calledExtra);

      const result = await service.done('t-1', { doctorId: 'doc-01', patient: { fullName: 'Anh Nguyen' } } as any, staff);

      expect(seats['slot-1']).toMatchObject({ bookedCount: 11, status: 'full' });
      expect(result.queueTicket.status).toBe('done');
    });
  });

  describe('slot-seat & getSlotSummary', () => {
    it('releaseSlotSeat: slot 11/10 trả 1 chỗ -> 10/10 vẫn full; trả tiếp -> 9/10 về free', async () => {
      const slots = installFakeSlotSeat(prisma, { s: { capacity: 10, bookedCount: 11, status: 'full' } });

      expect(await releaseSlotSeat(prisma, 's')).toMatchObject({ bookedCount: 10, status: 'full' });
      expect(await releaseSlotSeat(prisma, 's')).toMatchObject({ bookedCount: 9, status: 'free' });
      expect(await reserveExtraSlotSeat(prisma, 's')).toMatchObject({ bookedCount: 10, status: 'full' });
    });

    it('getSlotSummary trả đúng online, walk-in, phân bổ extra (allocated/locked/remaining) theo từng khung giờ', async () => {
      const slot0730 = new Date(Date.UTC(2026, 10, 20, 7, 30));
      const slot0930 = new Date(Date.UTC(2026, 10, 20, 9, 30));
      config = { extraSlotCapacity: 5, extraSlotBlock: false };
      allocations = [];
      setAllocation(20, 7, 30, 2, false);
      setAllocation(20, 9, 30, 1, true);

      prisma.appointmentSlot.findMany.mockResolvedValue([
        { slotId: 's-1', slotStartTime: slot0730, capacity: 10, bookedCount: 11 },
        { slotId: 's-2', slotStartTime: slot0930, capacity: 10, bookedCount: 3 },
      ]);
      prisma.appointment.findMany.mockResolvedValue([
        ...Array.from({ length: 6 }, () => ({ slotId: 's-1', bookingChannel: 'online', queueTicket: null })),
        ...Array.from({ length: 4 }, () => ({ slotId: 's-1', bookingChannel: 'walk_in', queueTicket: { isExtraSlot: false } })),
        { slotId: 's-1', bookingChannel: 'walk_in', queueTicket: { isExtraSlot: true } },
        { slotId: 's-2', bookingChannel: 'online', queueTicket: null },
        { slotId: 's-2', bookingChannel: 'online', queueTicket: null },
        { slotId: 's-2', bookingChannel: 'doctor_follow_up', queueTicket: null },
      ]);
      prisma.queueTicket.findMany.mockResolvedValue([
        { slotStartTime: slot0730, status: 'done', isExtraSlot: true },
        { slotStartTime: slot0730, status: 'waiting', isExtraSlot: true },
        { slotStartTime: slot0930, status: 'waiting', isExtraSlot: false },
      ]);

      const summary = await service.getSlotSummary('2026-11-20');

      expect(summary.extra).toEqual({
        capacity: 5,
        blocked: false,
        allocated: 3,
        unallocated: 2,
        used: 2,
        remaining: 3,
      });

      const w0730 = summary.slots.find((s) => s.startTime === '07:30')!;
      expect(w0730).toMatchObject({
        totalCapacity: 10,
        onlineCount: 6,
        walkInCount: 4,
        extraAllocated: 2,
        extraLocked: false,
        extraCount: 2,
        extraRemaining: 0,
        remainingSeats: 0,
      });

      const w0930 = summary.slots.find((s) => s.startTime === '09:30')!;
      expect(w0930).toMatchObject({
        totalCapacity: 10,
        onlineCount: 2,
        followUpCount: 1,
        walkInCount: 1,
        extraAllocated: 1,
        extraLocked: true,
        extraCount: 0,
        extraRemaining: 1,
        remainingSeats: 6,
      });
    });
  });
});
