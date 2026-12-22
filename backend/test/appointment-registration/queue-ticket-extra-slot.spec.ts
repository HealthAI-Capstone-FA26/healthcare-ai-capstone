import { ConflictException } from '@nestjs/common';
import { QueueTicketService } from '../../src/modules/patient-flow/appointment-registration/queue-ticket/queue-ticket.service';
import { releaseSlotSeat, reserveExtraSlotSeat } from '../../src/common/utils/slot-seat.util';
import { installFakeSlotSeat } from '../common/fake-slot-seat';

// Chỗ extra cho bệnh nhân walk-in: k vé/ngày toàn phòng khám, admin khoá/mở bất cứ lúc nào, vé đã cấp vẫn được khám.
describe('QueueTicketService — extra slot walk-in', () => {
  let service: QueueTicketService;
  let prisma: any;
  let invoiceService: any;
  let patientService: any;
  // Cấu hình admin (null = chưa có dòng cấu hình) và các vé extra đã cấp (date = ngày vé, cancelled = đã huỷ)
  let config: { extraSlotCapacity: number; extraSlotBlock: boolean } | null;
  let extraTickets: Array<{ date: string; cancelled: boolean }>;
  let holdingTickets: number;
  // Slot theo khung giờ; mặc định mọi khung đều ĐẦY 10/10 (để buộc đi vào nhánh extra)
  let windowRows: Record<number, any[]>;

  const doctorRow = { doctorId: 'doc-01', doctor: { doctorCode: 'BS01', fullName: 'BS Một', title: 'BS' } };
  const fullRow = { slotId: 'slot-1', capacity: 10, bookedCount: 10, status: 'full', schedule: doctorRow };
  const day = (d: number) => Date.UTC(2026, 10, d);
  const at = (d: number, hh: number, mm = 0) => new Date(Date.UTC(2026, 10, d, hh - 7, mm)); // giờ bệnh viện = UTC+7
  const staff: any = { userId: 'recep-01', permissions: [] };

  beforeEach(() => {
    delete process.env.HOSPITAL_CLOCK_OVERRIDE;
    config = { extraSlotCapacity: 5, extraSlotBlock: false };
    extraTickets = [];
    holdingTickets = 0;
    windowRows = {};
    prisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      queueTicket: {
        aggregate: jest.fn().mockResolvedValue({ _max: { ticketNumber: null } }),
        create: jest.fn(async ({ data }: any) => {
          if (data.isExtraSlot) extraTickets.push({ date: data.ticketDate.toISOString().slice(0, 10), cancelled: false });
          return { ticketId: 't-1', calledAt: null, counterNumber: null, ...data };
        }),
        count: jest.fn(async ({ where }: any) => {
          if (where?.isExtraSlot === true) {
            const date = where.ticketDate.toISOString().slice(0, 10);
            return extraTickets.filter((t) => t.date === date && !t.cancelled).length;
          }
          return where?.slotStartTime ? holdingTickets : 0;
        }),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      appointmentSlot: {
        findMany: jest.fn(async ({ where }: any) => windowRows[where.slotStartTime.getTime()] ?? [fullRow]),
      },
      securitySetting: { findFirst: jest.fn(async () => config) },
      appointment: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(), update: jest.fn() },
      doctor: { findUnique: jest.fn().mockResolvedValue({ doctorId: 'doc-01' }) },
      patient: { findUnique: jest.fn().mockResolvedValue({ patientId: 'p' }) },
      receptionCheckin: { create: jest.fn() },
      invoice: { findFirst: jest.fn() },
    };
    patientService = { createDraftPatientRecord: jest.fn().mockResolvedValue({ patientId: 'pat-new' }) };
    invoiceService = { generate: jest.fn().mockResolvedValue({ invoiceId: 'inv-1', status: 'pending' }) };
    service = new QueueTicketService(prisma, patientService, invoiceService, { emit: jest.fn() } as any, { enqueue: jest.fn() } as any);
    jest.useFakeTimers({ now: at(20, 10, 0) }); // khung hiện tại 09:30–11:30, khung sau còn 90 phút nên không được nhận
  });

  afterEach(() => jest.useRealTimers());

  describe('issueWalkInTicket', () => {
    it('k = 0 -> không cấp vé extra', async () => {
      config = { extraSlotCapacity: 0, extraSlotBlock: false };

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('đang khoá (extraSlotBlock = true) hoặc chưa có cấu hình -> không cấp vé extra', async () => {
      config = { extraSlotCapacity: 5, extraSlotBlock: true };
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);

      config = null;
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('khung hiện tại đầy, mở extra -> cấp vé is_extra_slot = true cho khung hiện tại', async () => {
      const ticket = await service.issueWalkInTicket();

      expect(prisma.queueTicket.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ isExtraSlot: true, slotStartTime: new Date(Date.UTC(2026, 10, 20, 9, 30)) }),
      });
      expect(ticket.isExtraSlot).toBe(true);
      expect(ticket.slotEndTime).toEqual(new Date(Date.UTC(2026, 10, 20, 11, 30)));
    });

    it('k=5, đã dùng 3, khoá thì không cấp thêm; mở lại thì còn đúng 2', async () => {
      extraTickets = Array.from({ length: 3 }, () => ({ date: '2026-11-20', cancelled: false }));

      config = { extraSlotCapacity: 5, extraSlotBlock: true }; // admin khoá
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(extraTickets).toHaveLength(3);

      config = { extraSlotCapacity: 5, extraSlotBlock: false }; // mở lại -> hiệu lực ngay
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(extraTickets).toHaveLength(5);
    });

    it('giảm k xuống dưới số đã dùng -> còn 0', async () => {
      extraTickets = Array.from({ length: 3 }, () => ({ date: '2026-11-20', cancelled: false }));
      config = { extraSlotCapacity: 2, extraSlotBlock: false };

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('hai request đồng thời khi còn 1 extra -> chỉ 1 request thành công (advisory lock theo ngày tuần tự hoá)', async () => {
      config = { extraSlotCapacity: 1, extraSlotBlock: false };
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

    it('huỷ vé extra -> được hoàn lại 1 chỗ; đếm loại vé huỷ và vé có appointment đã huỷ', async () => {
      config = { extraSlotCapacity: 1, extraSlotBlock: false };
      await service.issueWalkInTicket();
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException); // hết chỗ extra

      extraTickets[0].cancelled = true; // vé bị huỷ
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });

      expect(prisma.queueTicket.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          isExtraSlot: true,
          status: { not: 'cancelled' },
          OR: [{ appointmentId: null }, { appointment: { status: { not: 'cancelled' } } }],
        }),
      });
    });

    it('sang ngày mới thì đếm lại từ 0', async () => {
      extraTickets = Array.from({ length: 5 }, () => ({ date: '2026-11-20', cancelled: false }));
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException); // hết extra hôm nay

      jest.setSystemTime(at(21, 10, 0));
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ isExtraSlot: true });
      expect(prisma.queueTicket.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ isExtraSlot: true, ticketDate: new Date(day(21)) }),
      });
    });

    it('khung hiện tại không có slot active của bác sĩ active -> không cấp vé extra', async () => {
      windowRows[Date.UTC(2026, 10, 20, 9, 30)] = [];

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('vé extra chỉ tính ở slot free/full, loại blocked/cancelled và schedule/bác sĩ không active', async () => {
      await service.issueWalkInTicket();

      expect(prisma.appointmentSlot.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: ['free', 'full'] },
            schedule: { status: 'active', doctor: { isActive: true } },
          }),
        }),
      );
    });

    it('walk-in thường không đổi: khung hiện tại còn chỗ -> vé thường, không đọc cấu hình extra', async () => {
      windowRows[Date.UTC(2026, 10, 20, 9, 30)] = [{ ...fullRow, bookedCount: 4, status: 'free' }];

      const ticket = await service.issueWalkInTicket();

      expect(ticket.isExtraSlot).toBe(false);
      expect(prisma.securitySetting.findFirst).not.toHaveBeenCalled();
    });

    it('walk-in thường không đổi: khung kế tiếp (<= 15 phút) còn chỗ được ưu tiên hơn extra', async () => {
      jest.setSystemTime(at(20, 11, 20));
      windowRows[Date.UTC(2026, 10, 20, 11, 30)] = [{ ...fullRow, bookedCount: 2, status: 'free' }];

      const ticket = await service.issueWalkInTicket();

      expect(ticket.isExtraSlot).toBe(false);
      expect(ticket.slotStartTime).toEqual(new Date(Date.UTC(2026, 10, 20, 11, 30)));
      expect(prisma.securitySetting.findFirst).not.toHaveBeenCalled();
    });

    it('vé extra không bị tính vào số vé đang giữ chỗ của khung (đếm giữ chỗ chỉ lấy vé thường)', async () => {
      await service.issueWalkInTicket();

      expect(prisma.queueTicket.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ isExtraSlot: false, status: { in: ['waiting', 'called'] } }),
      });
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

    it('available-doctors của vé extra liệt kê cả slot full (remainingSeats = 0)', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ slotStartTime: windowStart, isExtraSlot: true });

      const res = await service.getAvailableDoctors('t-1');

      expect(res).toEqual([expect.objectContaining({ doctorId: 'doc-01', slotId: 'slot-1', remainingSeats: 0 })]);
    });

    it('available-doctors của vé thường giữ nguyên: chỉ slot free còn chỗ', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ slotStartTime: windowStart, isExtraSlot: false });

      await expect(service.getAvailableDoctors('t-1')).resolves.toEqual([]);
      expect(prisma.appointmentSlot.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ status: 'free' }) }),
      );
    });

    it('done vé extra: giữ chỗ vượt capacity (11/10, vẫn full) dù admin đã khoá và k = 0', async () => {
      config = { extraSlotCapacity: 0, extraSlotBlock: true };
      prisma.queueTicket.findUnique.mockResolvedValue(calledExtra);

      const result = await service.done('t-1', { doctorId: 'doc-01', patient: { fullName: 'Anh Nguyen' } } as any, staff);

      expect(seats['slot-1']).toMatchObject({ bookedCount: 11, status: 'full' });
      expect(prisma.appointment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ slotId: 'slot-1', seatCounted: true, bookingChannel: 'walk_in' }),
      });
      expect(result.queueTicket.status).toBe('done');
      expect(prisma.securitySetting.findFirst).not.toHaveBeenCalled();
    });

    it('done vé extra: slot blocked/cancelled bị loại khỏi danh sách -> không giữ chỗ', async () => {
      prisma.appointmentSlot.findMany.mockResolvedValue([]); // truy vấn extra đã lọc blocked/cancelled
      prisma.queueTicket.findUnique.mockResolvedValue(calledExtra);

      await expect(service.done('t-1', { doctorId: 'doc-01', patient: {} } as any, staff)).rejects.toThrow(ConflictException);
      expect(seats['slot-1']).toMatchObject({ bookedCount: 10, status: 'full' });
    });

    it('done vé thường không đổi: slot đã full thì không giữ chỗ được', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ...calledExtra, isExtraSlot: false });

      await expect(service.done('t-1', { doctorId: 'doc-01', patient: {} } as any, staff)).rejects.toThrow(ConflictException);
      expect(seats['slot-1']).toMatchObject({ bookedCount: 10, status: 'full' });
    });
  });

  describe('slot-seat (giả lập 2 câu UPDATE)', () => {
    it('reserveExtraSlotSeat: vượt capacity, giữ full; slot blocked/cancelled -> null', async () => {
      const slots = installFakeSlotSeat(prisma, {
        full: { capacity: 10, bookedCount: 10, status: 'full' },
        free: { capacity: 10, bookedCount: 3, status: 'free' },
        blocked: { capacity: 10, bookedCount: 3, status: 'blocked' },
        cancelled: { capacity: 10, bookedCount: 3, status: 'cancelled' },
      });

      expect(await reserveExtraSlotSeat(prisma, 'full')).toMatchObject({ bookedCount: 11, capacity: 10, status: 'full' });
      expect(await reserveExtraSlotSeat(prisma, 'free')).toMatchObject({ bookedCount: 4, status: 'free' });
      expect(await reserveExtraSlotSeat(prisma, 'blocked')).toBeNull();
      expect(await reserveExtraSlotSeat(prisma, 'cancelled')).toBeNull();
      expect(slots.blocked.bookedCount).toBe(3);
    });

    it('releaseSlotSeat: slot 11/10 trả 1 chỗ -> 10/10 vẫn full; trả tiếp -> 9/10 mới về free', async () => {
      const slots = installFakeSlotSeat(prisma, { s: { capacity: 10, bookedCount: 11, status: 'full' } });

      expect(await releaseSlotSeat(prisma, 's')).toMatchObject({ bookedCount: 10, status: 'full' });
      expect(await releaseSlotSeat(prisma, 's')).toMatchObject({ bookedCount: 9, status: 'free' });
      expect(slots.s).toMatchObject({ bookedCount: 9, status: 'free' });
    });
  });
});
