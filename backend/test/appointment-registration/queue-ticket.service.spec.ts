import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { QueueTicketService } from '../../src/modules/patient-flow/appointment-registration/queue-ticket/queue-ticket.service';
import { QUEUE_TICKET_EVENT } from '../../src/modules/patient-flow/appointment-registration/queue-ticket/queue-ticket.events';
import { compareQueueTickets } from '../../src/common/constants/queue-ticket.constants';
import { installFakeSlotSeat } from '../common/fake-slot-seat';

const p2002 = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' } as any);
const p2025 = () => new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: 'test' } as any);

describe('QueueTicketService (F-04 Reception and queue)', () => {
  let service: QueueTicketService;
  let prisma: any;
  let patientService: any;
  let invoiceService: any;
  let eventEmitter: any;
  let notificationService: any;
  let auditLogService: any;
  // Số vé waiting/called đang giữ chỗ của khung (trả về cho count có lọc slotStartTime) và slot active của từng khung
  let holdingTickets: number;
  let slotsByWindow: Record<number, Array<{ capacity: number; bookedCount: number }>>;

  beforeEach(() => {
    prisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      queueTicket: {
        aggregate: jest.fn().mockResolvedValue({ _max: { ticketNumber: null } }),
        create: jest.fn(async ({ data }: any) => ({ ticketId: 't-1', ticketDate: new Date('2026-11-20'), calledAt: null, counterNumber: null, ...data })),
        count: jest.fn(async ({ where }: any) => (where?.slotStartTime ? holdingTickets : 3)),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        updateMany: jest.fn(),
        findUniqueOrThrow: jest.fn(),
      },
      appointmentSlot: {
        findMany: jest.fn(async ({ where }: any) => slotsByWindow[where.slotStartTime.getTime()] ?? []),
      },
      appointment: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(), update: jest.fn() },
      doctor: { findUnique: jest.fn() },
      doctorSchedule: { findMany: jest.fn().mockResolvedValue([]) },
      patient: { findUnique: jest.fn() },
      receptionCheckin: { create: jest.fn() },
      invoice: { findFirst: jest.fn() },
    };
    patientService = { createDraftPatientRecord: jest.fn() };
    invoiceService = { generate: jest.fn() };
    eventEmitter = { emit: jest.fn() };
    notificationService = { enqueue: jest.fn() };
    auditLogService = { record: jest.fn().mockResolvedValue(undefined) };
    holdingTickets = 0;
    slotsByWindow = {};
    service = new QueueTicketService(prisma, patientService, invoiceService, eventEmitter, notificationService, undefined, auditLogService);
  });

  afterEach(() => jest.useRealTimers());

  // ---------------------------------------------------------------- issueWalkInTicket (B)
  describe('issueWalkInTicket', () => {
    // Giờ bệnh viện = UTC+7 đóng gói thành Date UTC; ngày 2026-11-20. Khung slot 120 phút: 07:30, 09:30, 11:30, 13:30, 15:30, 17:30.
    const win = (hh: number, mm: number) => Date.UTC(2026, 10, 20, hh, mm);
    const at = (hospitalHh: number, hospitalMm: number, sec = 0) =>
      new Date(Date.UTC(2026, 10, 20, hospitalHh - 7, hospitalMm, sec));
    const openWindow = (hh: number, mm: number, seats = 10) => {
      slotsByWindow[win(hh, mm)] = [{ capacity: seats, bookedCount: 0 }];
    };

    beforeEach(() => {
      jest.useFakeTimers({ now: at(10, 0) }); // khung hiện tại 09:30–11:30
      openWindow(9, 30);
      openWindow(11, 30);
    });

    it('UTCID01 [N]: first ticket of the day -> B001 waiting for the current window, no appointment, advisory lock taken, ISSUED event emitted', async () => {
      const ticket = await service.issueWalkInTicket();

      expect(ticket).toMatchObject({ ticketPrefix: 'B', ticketNumber: 1, status: 'waiting', appointmentId: null });
      expect(ticket.slotStartTime).toEqual(new Date(win(9, 30)));
      expect(ticket.slotEndTime).toEqual(new Date(win(11, 30)));
      // 1 khoá theo ngày để quyết định khung + 1 khoá theo prefix của createTicket
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
      expect(eventEmitter.emit).toHaveBeenCalledWith(QUEUE_TICKET_EVENT.ISSUED, expect.objectContaining({ ticketLabel: 'B001', waitingCount: 3 }));
    });

    it('UTCID02 [N]: next number = current max + 1 for the same prefix/day', async () => {
      prisma.queueTicket.aggregate.mockResolvedValue({ _max: { ticketNumber: 7 } });

      const ticket = await service.issueWalkInTicket();

      expect(ticket.ticketNumber).toBe(8);
      expect(prisma.queueTicket.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ ticketPrefix: 'B' }) }));
    });

    it('UTCID03 [B]: unique-constraint clash (P2002) is retried once with a fresh number', async () => {
      prisma.queueTicket.aggregate.mockResolvedValueOnce({ _max: { ticketNumber: 4 } }).mockResolvedValueOnce({ _max: { ticketNumber: 5 } });
      prisma.queueTicket.create.mockRejectedValueOnce(p2002());

      const ticket = await service.issueWalkInTicket();

      expect(prisma.queueTicket.create).toHaveBeenCalledTimes(2);
      expect(ticket.ticketNumber).toBe(6);
    });

    it('UTCID04 [A]: second consecutive P2002 is rethrown (no endless retry)', async () => {
      prisma.queueTicket.create.mockRejectedValue(p2002());

      await expect(service.issueWalkInTicket()).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(prisma.queueTicket.create).toHaveBeenCalledTimes(2);
    });

    it('UTCID05 [A]: non-unique DB error is rethrown immediately', async () => {
      prisma.queueTicket.create.mockRejectedValue(new Error('db down'));

      await expect(service.issueWalkInTicket()).rejects.toThrow('db down');
      expect(prisma.queueTicket.create).toHaveBeenCalledTimes(1);
    });

    it('UTCID06 [A]: realtime-event failure never breaks ticket issuing', async () => {
      // Chỉ câu đếm waitingCount của event lỗi; câu đếm giữ chỗ của khung (có slotStartTime) vẫn chạy bình thường.
      prisma.queueTicket.count.mockImplementation(async ({ where }: any) => {
        if (where?.slotStartTime) return holdingTickets;
        throw new Error('count failed');
      });

      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ ticketPrefix: 'B' });
    });

    it('[N]: seats of a window are summed over ALL active slots (several doctors) minus waiting/called tickets', async () => {
      slotsByWindow[win(9, 30)] = [
        { capacity: 10, bookedCount: 9 }, // còn 1
        { capacity: 10, bookedCount: 10 }, // đầy
        { capacity: 10, bookedCount: 8 }, // còn 2
      ];
      holdingTickets = 2; // còn 3 - 2 = 1 chỗ

      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ slotStartTime: new Date(win(9, 30)) });
    });

    it('[B]: current window has exactly 0 seats left once waiting/called tickets are counted -> falls through (not issued for the current window)', async () => {
      slotsByWindow[win(9, 30)] = [{ capacity: 10, bookedCount: 9 }];
      holdingTickets = 1; // 1 - 1 = 0, còn 90 phút tới khung sau -> từ chối

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('[A]: current window full and more than 15 minutes before the next window -> rejected', async () => {
      slotsByWindow[win(9, 30)] = [{ capacity: 10, bookedCount: 10 }];

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('[B]: boundary — full window, exactly 15:00 before next window (11:15:00) -> ticket of the NEXT window; 15:01 before (11:14:59) -> rejected', async () => {
      slotsByWindow[win(9, 30)] = [{ capacity: 10, bookedCount: 10 }];

      jest.setSystemTime(at(11, 15, 0));
      const ticket = await service.issueWalkInTicket();
      expect(ticket.slotStartTime).toEqual(new Date(win(11, 30)));
      expect(ticket.slotEndTime).toEqual(new Date(win(13, 30)));

      jest.setSystemTime(at(11, 14, 59));
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
    });

    it('[A]: full window, within 15 minutes, but the next window is also full -> rejected', async () => {
      slotsByWindow[win(9, 30)] = [{ capacity: 10, bookedCount: 10 }];
      slotsByWindow[win(11, 30)] = [{ capacity: 10, bookedCount: 10 }];
      jest.setSystemTime(at(11, 20));

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
    });

    it('[A]: last window (17:30–19:30) full near its end has no next window -> rejected', async () => {
      slotsByWindow[win(17, 30)] = [{ capacity: 10, bookedCount: 10 }];
      jest.setSystemTime(at(19, 20));

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
    });

    it('[A]: outside working hours (before 07:30, from 19:30) -> rejected with a clear error', async () => {
      jest.setSystemTime(at(7, 29, 59));
      await expect(service.issueWalkInTicket()).rejects.toThrow(BadRequestException);

      jest.setSystemTime(at(19, 30, 0));
      await expect(service.issueWalkInTicket()).rejects.toThrow(BadRequestException);
      expect(prisma.queueTicket.create).not.toHaveBeenCalled();
    });

    it('[B]: window boundaries — 11:30:00 already belongs to the 11:30–13:30 window', async () => {
      openWindow(11, 30);
      jest.setSystemTime(at(11, 30, 0));

      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ slotStartTime: new Date(win(11, 30)) });
    });

    it('[A]: with no active slot at all in the window (no schedule) the window counts as full', async () => {
      slotsByWindow = {};

      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);
    });

    it('[N]: queries only ACTIVE slots (schedule not cancelled, slot not blocked/cancelled)', async () => {
      await service.issueWalkInTicket();

      expect(prisma.appointmentSlot.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { notIn: ['blocked', 'cancelled'] },
            schedule: { status: { not: 'cancelled' } },
          }),
        }),
      );
    });

    it('[A]: many people grabbing the LAST seat -> only the first is issued, the day lock is taken on every attempt', async () => {
      slotsByWindow[win(9, 30)] = [{ capacity: 10, bookedCount: 9 }]; // còn 1 chỗ
      prisma.queueTicket.create.mockImplementation(async ({ data }: any) => {
        holdingTickets += 1; // vé mới giữ chỗ ngay trong transaction
        return { ticketId: 't-x', ticketDate: new Date('2026-11-20'), calledAt: null, counterNumber: null, ...data };
      });

      // pg_advisory_xact_lock tuần tự hoá các transaction cùng ngày: mô phỏng bằng hàng đợi promise.
      let lockChain: Promise<unknown> = Promise.resolve();
      prisma.$transaction.mockImplementation((cb: any) => {
        const run = lockChain.then(() => cb(prisma));
        lockChain = run.catch(() => undefined);
        return run;
      });

      const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => service.issueWalkInTicket()));

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(4);
      expect(prisma.queueTicket.create).toHaveBeenCalledTimes(1);
      // Mỗi lần bốc đều lấy advisory lock theo ngày (lock thật tuần tự hoá các transaction)
      expect(prisma.$executeRaw.mock.calls.filter(([strings]: any[]) => String(strings).includes('pg_advisory_xact_lock')).length).toBeGreaterThanOrEqual(5);
    });
  });

  // ---------------------------------------------------------------- getAvailableDoctors
  describe('getAvailableDoctors', () => {
    const windowStart = new Date(Date.UTC(2026, 10, 20, 9, 30));
    const slot = (over: Record<string, any>) => ({
      slotId: 'slot-1',
      capacity: 10,
      bookedCount: 3,
      status: 'free',
      schedule: { doctorId: 'doc-1', doctor: { doctorCode: 'BS01', fullName: 'BS Một', title: 'BS' } },
      ...over,
    });

    it('[A]: unknown ticket -> NotFoundException', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(null);

      await expect(service.getAvailableDoctors('nope')).rejects.toThrow(NotFoundException);
    });

    it('[N]: legacy ticket without slotStartTime -> [] (no query)', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ slotStartTime: null });

      await expect(service.getAvailableDoctors('t-1')).resolves.toEqual([]);
      expect(prisma.appointmentSlot.findMany).not.toHaveBeenCalled();
    });

    it('[N]: no doctor has a slot in the window -> []', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ slotStartTime: windowStart });
      prisma.appointmentSlot.findMany.mockResolvedValue([]);

      await expect(service.getAvailableDoctors('t-1')).resolves.toEqual([]);
    });

    it('[N]: returns doctorId, slotId and remaining seats, only slots with seats left, sorted by doctor code; filters active doctor/schedule in the query', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ slotStartTime: windowStart });
      prisma.appointmentSlot.findMany.mockResolvedValue([
        slot({ slotId: 'slot-2', bookedCount: 9, schedule: { doctorId: 'doc-2', doctor: { doctorCode: 'BS02', fullName: 'BS Hai', title: 'BS' } } }),
        slot({ slotId: 'slot-3', bookedCount: 10, schedule: { doctorId: 'doc-3', doctor: { doctorCode: 'BS03', fullName: 'BS Ba', title: null } } }),
        slot({ slotId: 'slot-1', bookedCount: 3 }),
      ]);

      const res = await service.getAvailableDoctors('t-1');

      expect(res.map((r) => [r.doctorId, r.slotId, r.remainingSeats])).toEqual([
        ['doc-1', 'slot-1', 7],
        ['doc-2', 'slot-2', 1],
      ]);
      expect(prisma.appointmentSlot.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            slotStartTime: windowStart,
            status: 'free',
            schedule: { status: 'active', doctor: { isActive: true } },
          }),
        }),
      );
    });
  });

  // ---------------------------------------------------------------- cancel / skip
  describe('cancel & skip', () => {
    const staff: any = { userId: 'recep-01', permissions: [] };

    beforeEach(() => {
      prisma.queueTicket.updateMany.mockResolvedValue({ count: 1 });
    });

    it('[N]: cancel a waiting ticket -> cancelled, reason audited, CANCELLED event, bookedCount untouched', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ticketId: 't-1', status: 'waiting' });
      prisma.queueTicket.findUniqueOrThrow.mockResolvedValue({
        ticketId: 't-1', ticketPrefix: 'B', ticketNumber: 1, status: 'cancelled', counterNumber: null, ticketDate: new Date('2026-11-20'), calledAt: null,
      });

      const res = await service.cancel('t-1', { reason: 'Bệnh nhân bỏ về' }, staff);

      expect(res.status).toBe('cancelled');
      expect(prisma.queueTicket.updateMany).toHaveBeenCalledWith({
        where: { ticketId: 't-1', status: { in: ['waiting', 'called'] } },
        data: { status: 'cancelled' },
      });
      expect(auditLogService.record).toHaveBeenCalledWith(
        expect.objectContaining({ resourceType: 'queue_ticket', resourceId: 't-1', accessReason: 'Bệnh nhân bỏ về', actorUserId: 'recep-01' }),
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(QUEUE_TICKET_EVENT.CANCELLED, expect.objectContaining({ ticketLabel: 'B001' }));
      expect(prisma.appointmentSlot.findMany).not.toHaveBeenCalled();
    });

    it('[N]: skip a called ticket -> skipped + SKIPPED event', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ticketId: 't-1', status: 'called' });
      prisma.queueTicket.findUniqueOrThrow.mockResolvedValue({
        ticketId: 't-1', ticketPrefix: 'B', ticketNumber: 1, status: 'skipped', counterNumber: 'Quầy 1', ticketDate: new Date('2026-11-20'), calledAt: new Date(),
      });

      const res = await service.skip('t-1', staff);

      expect(res.status).toBe('skipped');
      expect(eventEmitter.emit).toHaveBeenCalledWith(QUEUE_TICKET_EVENT.SKIPPED, expect.anything());
    });

    it.each(['done', 'cancelled', 'skipped'])('[A]: a %s ticket cannot be cancelled', async (status) => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ticketId: 't-1', status });

      await expect(service.cancel('t-1', { reason: 'x' }, staff)).rejects.toThrow(BadRequestException);
      expect(prisma.queueTicket.updateMany).not.toHaveBeenCalled();
    });

    it('[A]: unknown ticket -> NotFoundException', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(null);

      await expect(service.skip('nope', staff)).rejects.toThrow(NotFoundException);
    });

    it('[A]: ticket changed state concurrently (updateMany count 0) -> BadRequestException, no event', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ticketId: 't-1', status: 'waiting' });
      prisma.queueTicket.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.cancel('t-1', { reason: 'x' }, staff)).rejects.toThrow(BadRequestException);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('[N]: a cancelled ticket stops holding a seat (window seat count only counts waiting/called)', async () => {
      // Sau khi huỷ, vé không còn thuộc waiting/called nên truy vấn đếm giữ chỗ (status in waiting, called) không thấy nó.
      jest.useFakeTimers({ now: new Date(Date.UTC(2026, 10, 20, 3, 0)) });
      slotsByWindow[Date.UTC(2026, 10, 20, 9, 30)] = [{ capacity: 10, bookedCount: 9 }];
      holdingTickets = 1;
      await expect(service.issueWalkInTicket()).rejects.toThrow(ConflictException);

      holdingTickets = 0; // vé kia đã bị huỷ/bỏ số
      await expect(service.issueWalkInTicket()).resolves.toMatchObject({ ticketPrefix: 'B' });
      expect(prisma.queueTicket.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ status: { in: ['waiting', 'called'] } }),
      });
    });
  });

  // ---------------------------------------------------------------- issueTicketForAppointment (A)
  describe('issueTicketForAppointment', () => {
    it('UTCID01 [N]: online check-in ticket uses prefix A, is linked to the appointment and numbered independently from B', async () => {
      prisma.queueTicket.aggregate.mockResolvedValue({ _max: { ticketNumber: 2 } });

      const ticket = await service.issueTicketForAppointment(prisma, { appointmentId: 'apt-01' } as any, 'A' as any);

      expect(ticket).toMatchObject({ ticketPrefix: 'A', ticketNumber: 3, appointmentId: 'apt-01', status: 'waiting' });
      expect(prisma.queueTicket.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ ticketPrefix: 'A' }) }));
    });
  });

  // ---------------------------------------------------------------- call
  describe('call', () => {
    it('UTCID01 [N]: waiting -> called with counter number, CALLED event emitted', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ticketId: 't-1', status: 'waiting', appointment: null });
      prisma.queueTicket.update.mockResolvedValue({
        ticketId: 't-1', ticketPrefix: 'B', ticketNumber: 1, status: 'called', counterNumber: 'Quầy 1', ticketDate: new Date('2026-11-20'), calledAt: new Date(),
      });

      const result = await service.call('t-1', { counterNumber: 'Quầy 1' } as any);

      expect(result.status).toBe('called');
      expect(eventEmitter.emit).toHaveBeenCalledWith(QUEUE_TICKET_EVENT.CALLED, expect.objectContaining({ counterNumber: 'Quầy 1' }));
    });

    it('UTCID02 [A]: only waiting tickets can be called', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ticketId: 't-1', status: 'done', appointment: null });

      await expect(service.call('t-1', { counterNumber: 'Quầy 1' } as any)).rejects.toThrow(BadRequestException);
      expect(prisma.queueTicket.update).not.toHaveBeenCalled();
    });

    it('UTCID03 [A]: unknown ticket -> NotFoundException', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(null);

      await expect(service.call('nope', {} as any)).rejects.toThrow(NotFoundException);
    });

    it('UTCID04 [N]: notification failure does not break calling a ticket of an online patient', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({
        ticketId: 't-1', status: 'waiting', ticketDate: new Date('2026-11-20'), appointment: { patient: { patientId: 'pat-1', userId: 'u-1' } },
      });
      prisma.queueTicket.findMany.mockResolvedValue([
        { ticketId: 't-1', ticketPrefix: 'A', ticketNumber: 1, status: 'waiting', issuedAt: new Date('2026-11-20T01:00:00Z'), appointment: { priority: 'normal' } },
      ]);
      prisma.queueTicket.update.mockResolvedValue({
        ticketId: 't-1', ticketPrefix: 'A', ticketNumber: 1, status: 'called', counterNumber: null, ticketDate: new Date('2026-11-20'), calledAt: new Date(),
      });
      notificationService.enqueue.mockRejectedValue(new Error('smtp down'));

      await expect(service.call('t-1', {} as any)).resolves.toMatchObject({ status: 'called' });
    });

    it('UTCID05 [A]: cannot dequeue/call a ticket in the middle of the queue (strict FIFO)', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({
        ticketId: 't-2', ticketPrefix: 'B', ticketNumber: 2, status: 'waiting', ticketDate: new Date('2026-11-20'), appointment: null,
      });
      prisma.queueTicket.findMany.mockResolvedValue([
        { ticketId: 't-1', ticketPrefix: 'B', ticketNumber: 1, status: 'waiting', issuedAt: new Date('2026-11-20T01:00:00Z'), appointment: null },
        { ticketId: 't-2', ticketPrefix: 'B', ticketNumber: 2, status: 'waiting', issuedAt: new Date('2026-11-20T01:05:00Z'), appointment: null },
      ]);

      await expect(service.call('t-2', { counterNumber: 'Quầy 1' } as any)).rejects.toThrow(BadRequestException);
      expect(prisma.queueTicket.update).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------- callNext
  describe('callNext', () => {
    it('UTCID01 [N]: server picks the head itself — pure FIFO: the at-hospital ticket issued first is called before a later online (A) ticket', async () => {
      prisma.queueTicket.findMany.mockResolvedValue([
        { ticketId: 't-b', ticketPrefix: 'B', ticketNumber: 1, issuedAt: new Date('2026-11-20T01:00:00Z') },
        { ticketId: 't-a', ticketPrefix: 'A', ticketNumber: 1, issuedAt: new Date('2026-11-20T01:10:00Z') },
      ]);
      prisma.queueTicket.update.mockResolvedValue({
        ticketId: 't-b', ticketPrefix: 'B', ticketNumber: 1, status: 'called', counterNumber: 'Quầy 2', ticketDate: new Date('2026-11-20'), calledAt: new Date(),
      });
      prisma.queueTicket.findUnique.mockResolvedValue({ appointment: { patient: { patientId: 'pat-1', userId: 'u-1' } } });

      const result = await service.callNext({ counterNumber: 'Quầy 2' } as any);

      expect(prisma.queueTicket.update).toHaveBeenCalledWith(expect.objectContaining({ where: { ticketId: 't-b', status: 'waiting' } }));
      expect(result.status).toBe('called');
      expect(eventEmitter.emit).toHaveBeenCalledWith(QUEUE_TICKET_EVENT.CALLED, expect.objectContaining({ counterNumber: 'Quầy 2' }));
      expect(notificationService.enqueue).toHaveBeenCalled();
    });

    it('UTCID02 [A]: empty queue -> NotFoundException, nothing is updated', async () => {
      prisma.queueTicket.findMany.mockResolvedValue([]);

      await expect(service.callNext({ counterNumber: 'Quầy 1' } as any)).rejects.toThrow(NotFoundException);
      expect(prisma.queueTicket.update).not.toHaveBeenCalled();
    });

    it('UTCID03 [N]: older at-hospital ticket is called before a newer legacy online (A) ticket', async () => {
      prisma.queueTicket.findMany.mockResolvedValue([
        { ticketId: 't-a', ticketPrefix: 'A', ticketNumber: 1, issuedAt: new Date('2026-11-20T01:20:00Z') },
        { ticketId: 't-b', ticketPrefix: 'B', ticketNumber: 1, issuedAt: new Date('2026-11-20T01:00:00Z') },
      ]);
      prisma.queueTicket.update.mockResolvedValue({
        ticketId: 't-b', ticketPrefix: 'B', ticketNumber: 1, status: 'called', counterNumber: null, ticketDate: new Date('2026-11-20'), calledAt: new Date(),
      });
      prisma.queueTicket.findUnique.mockResolvedValue({ appointment: null });

      await service.callNext({} as any);

      expect(prisma.queueTicket.update).toHaveBeenCalledWith(expect.objectContaining({ where: { ticketId: 't-b', status: 'waiting' } }));
    });
  });

  // ---------------------------------------------------------------- done
  describe('done', () => {
    const receptionist: any = { userId: 'recep-01', permissions: [] };
    const calledWalkIn = { ticketId: 't-1', status: 'called', counterNumber: 'Quầy 1', appointment: null };

    it('UTCID01 [A]: only a called ticket can be completed', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ...calledWalkIn, status: 'waiting' });

      await expect(service.done('t-1', { doctorId: 'doc-01', patientId: 'p' } as any, receptionist)).rejects.toThrow(BadRequestException);
    });

    it('UTCID02 [A]: walk-in ticket without patient info -> BadRequestException', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(calledWalkIn);

      await expect(service.done('t-1', { doctorId: 'doc-01' } as any, receptionist)).rejects.toThrow(BadRequestException);
    });

    it('UTCID03 [A]: walk-in with BOTH patientId and patient is ambiguous -> BadRequestException', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(calledWalkIn);

      await expect(service.done('t-1', { doctorId: 'doc-01', patientId: 'p', patient: {} } as any, receptionist)).rejects.toThrow(BadRequestException);
    });

    it('UTCID04 [A]: online appointment with unresolved patient (patientId null) must be synced first', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({
        ...calledWalkIn,
        appointment: { appointmentId: 'apt-01', patientId: null, doctorId: 'doc-01', status: 'confirmed' },
      });

      await expect(service.done('t-1', {} as any, receptionist)).rejects.toThrow(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('UTCID05 [A]: doctor not on an active shift right now -> BadRequestException (DS-02 step 5 precondition)', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(calledWalkIn);
      prisma.doctor.findUnique.mockResolvedValue({ doctorId: 'doc-01' });
      prisma.doctorSchedule.findMany.mockResolvedValue([]);

      await expect(service.done('t-1', { doctorId: 'doc-01', patientId: 'p' } as any, receptionist)).rejects.toThrow(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('UTCID06 [A]: unknown doctor -> NotFoundException', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(calledWalkIn);
      prisma.doctor.findUnique.mockResolvedValue(null);

      await expect(service.done('t-1', { doctorId: 'ghost', patientId: 'p' } as any, receptionist)).rejects.toThrow(NotFoundException);
    });

    describe('with the doctor on shift', () => {
      beforeEach(() => {
        // 03:00Z = 10:00 giờ bệnh viện (UTC+7); ca 07:30-11:30 (giờ lưu dạng UTC-time trong cột @db.Time)
        jest.useFakeTimers({ now: new Date('2026-11-20T03:00:00.000Z') });
        prisma.doctor.findUnique.mockResolvedValue({ doctorId: 'doc-01' });
        prisma.doctorSchedule.findMany.mockResolvedValue([
          { startTime: new Date('1970-01-01T07:30:00.000Z'), endTime: new Date('1970-01-01T11:30:00.000Z') },
        ]);
        prisma.queueTicket.update.mockImplementation(async ({ data }: any) => ({ ticketId: 't-1', ticketPrefix: 'B', ticketNumber: 1, ticketDate: new Date('2026-11-20'), calledAt: null, counterNumber: 'Quầy 1', ...data }));
        prisma.appointment.create.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-new', ...data }));
        prisma.appointment.update.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-new', ...data }));
      });

      it('UTCID07 [N]: walk-in -> draft patient + walk_in appointment, ticket done, ReceptionCheckin, appointment confirmed, invoice pending', async () => {
        prisma.queueTicket.findUnique.mockResolvedValue(calledWalkIn);
        patientService.createDraftPatientRecord.mockResolvedValue({ patientId: 'pat-new' });
        invoiceService.generate.mockResolvedValue({ invoiceId: 'inv-1', status: 'pending' });

        const result = await service.done('t-1', { doctorId: 'doc-01', patient: { fullName: 'Anh Nguyen Nguyen' }, reasonForVisit: 'Đau ngực' } as any, receptionist);

        expect(patientService.createDraftPatientRecord).toHaveBeenCalledWith({ fullName: 'Anh Nguyen Nguyen' }, prisma);
        expect(prisma.appointment.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ bookingChannel: 'walk_in', status: 'pending', patientId: 'pat-new', doctorId: 'doc-01', slotId: null, bookedByUserId: 'recep-01' }),
        });
        expect(prisma.queueTicket.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'done', appointmentId: 'apt-new' } }));
        expect(prisma.receptionCheckin.create).toHaveBeenCalledWith({
          data: { appointmentId: 'apt-new', receptionStaffUserId: 'recep-01', counterNumber: 'Quầy 1' },
        });
        expect(result.appointment.status).toBe('confirmed');
        expect(invoiceService.generate).toHaveBeenCalledWith({ appointmentId: 'apt-new' });
        expect(result.invoice).toMatchObject({ status: 'pending' });
      });

      it('UTCID08 [N]: online ticket keeps the pre-selected doctor and reuses its appointment (no new appointment)', async () => {
        prisma.queueTicket.findUnique.mockResolvedValue({
          ...calledWalkIn,
          appointment: { appointmentId: 'apt-01', patientId: 'pat-1', doctorId: 'doc-01', status: 'pending' },
        });
        invoiceService.generate.mockResolvedValue({ invoiceId: 'inv-1', status: 'pending' });

        const result = await service.done('t-1', { doctorId: 'doc-OTHER' } as any, receptionist);

        expect(prisma.appointment.create).not.toHaveBeenCalled();
        expect(prisma.appointment.update).toHaveBeenCalledWith({ where: { appointmentId: 'apt-01' }, data: { doctorId: 'doc-01', status: 'confirmed' } });
        expect(result.queueTicket.status).toBe('done');
      });

      it('UTCID09 [A]: two receptionists pressing done at once -> loser gets BadRequestException (P2025 mapped)', async () => {
        prisma.queueTicket.findUnique.mockResolvedValue(calledWalkIn);
        patientService.createDraftPatientRecord.mockResolvedValue({ patientId: 'pat-new' });
        prisma.queueTicket.update.mockRejectedValue(p2025());

        await expect(service.done('t-1', { doctorId: 'doc-01', patient: {} } as any, receptionist)).rejects.toThrow(BadRequestException);
        expect(prisma.receptionCheckin.create).not.toHaveBeenCalled();
      });

      it('UTCID10 [N]: invoice generation failure is swallowed, falls back to the latest existing invoice', async () => {
        prisma.queueTicket.findUnique.mockResolvedValue(calledWalkIn);
        patientService.createDraftPatientRecord.mockResolvedValue({ patientId: 'pat-new' });
        invoiceService.generate.mockRejectedValue(new Error('fee not configured'));
        prisma.invoice.findFirst.mockResolvedValue(null);

        const result = await service.done('t-1', { doctorId: 'doc-01', patient: {} } as any, receptionist);

        expect(result.invoice).toBeNull();
        expect(result.appointment.status).toBe('confirmed');
      });

      it('UTCID11 [B]: shift ends exactly at "now" is still on shift; one minute later is not', async () => {
        jest.setSystemTime(new Date('2026-11-20T04:30:00.000Z')); // 11:30 HCM = endTime
        prisma.queueTicket.findUnique.mockResolvedValue(calledWalkIn);
        patientService.createDraftPatientRecord.mockResolvedValue({ patientId: 'pat-new' });
        invoiceService.generate.mockResolvedValue({});
        await expect(service.done('t-1', { doctorId: 'doc-01', patient: {} } as any, receptionist)).resolves.toBeDefined();

        jest.setSystemTime(new Date('2026-11-20T04:31:00.000Z')); // 11:31 HCM
        await expect(service.done('t-1', { doctorId: 'doc-01', patient: {} } as any, receptionist)).rejects.toThrow(BadRequestException);
      });
    });
  });

  // ---------------------------------------------------------------- done (walk-in có khung giờ)
  describe('done — walk-in ticket with a time window (slotStartTime)', () => {
    const receptionist: any = { userId: 'recep-01', permissions: [] };
    const windowStart = new Date(Date.UTC(2026, 10, 20, 9, 30));
    const slotRow = (over: Record<string, any> = {}) => ({
      slotId: 'slot-1',
      capacity: 10,
      bookedCount: 3,
      status: 'free',
      schedule: { doctorId: 'doc-01', doctor: { doctorCode: 'BS01', fullName: 'BS Một', title: 'BS' } },
      ...over,
    });
    const calledTicket = { ticketId: 't-1', status: 'called', counterNumber: 'Quầy 1', appointment: null, slotStartTime: windowStart };
    let seats: Record<string, any>;

    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-11-20T03:00:00.000Z') });
      prisma.queueTicket.findUnique.mockResolvedValue(calledTicket);
      prisma.doctor.findUnique.mockResolvedValue({ doctorId: 'doc-01' });
      prisma.appointmentSlot.findMany.mockResolvedValue([slotRow()]);
      seats = installFakeSlotSeat(prisma, { 'slot-1': { capacity: 10, bookedCount: 3, status: 'free' } });
      prisma.patient.findUnique.mockResolvedValue({ patientId: 'p' });
      patientService.createDraftPatientRecord.mockResolvedValue({ patientId: 'pat-new' });
      invoiceService.generate.mockResolvedValue({ invoiceId: 'inv-1', status: 'pending' });
      prisma.queueTicket.update.mockImplementation(async ({ data }: any) => ({ ticketId: 't-1', ticketPrefix: 'B', ticketNumber: 1, ticketDate: new Date('2026-11-20'), calledAt: null, counterNumber: 'Quầy 1', ...data }));
      prisma.appointment.create.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-new', ...data }));
      prisma.appointment.update.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-new', ...data }));
    });

    it('[N]: reserves the seat, creates the appointment on that slot (seatCounted), does NOT check the current-hour shift', async () => {
      const result = await service.done('t-1', { doctorId: 'doc-01', patient: { fullName: 'Anh Nguyen Nguyen' } } as any, receptionist);

      expect(seats['slot-1']).toMatchObject({ bookedCount: 4, status: 'free' });
      expect(prisma.appointment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          bookingChannel: 'walk_in',
          slotId: 'slot-1',
          seatCounted: true,
          doctorId: 'doc-01',
          appointmentDate: new Date(Date.UTC(2026, 10, 20)),
          appointmentTime: windowStart,
        }),
      });
      expect(prisma.doctorSchedule.findMany).not.toHaveBeenCalled();
      expect(result.appointment.status).toBe('confirmed');
      expect(invoiceService.generate).toHaveBeenCalledWith({ appointmentId: 'apt-new' });
    });

    it('[B]: taking the last seat of the doctor slot flips it to full', async () => {
      seats['slot-1'].bookedCount = 9;
      prisma.appointmentSlot.findMany.mockResolvedValue([slotRow({ bookedCount: 9 })]);

      await service.done('t-1', { doctorId: 'doc-01', patientId: 'p' } as any, receptionist);

      expect(seats['slot-1']).toMatchObject({ bookedCount: 10, status: 'full' });
    });

    it('[A]: doctor not in the available-doctors list of the window -> ConflictException, nothing created', async () => {
      prisma.doctor.findUnique.mockResolvedValue({ doctorId: 'doc-99' });

      await expect(service.done('t-1', { doctorId: 'doc-99', patientId: 'p' } as any, receptionist)).rejects.toThrow(ConflictException);
      expect(prisma.appointment.create).not.toHaveBeenCalled();
      expect(prisma.receptionCheckin.create).not.toHaveBeenCalled();
    });

    it('[A]: the slot became full right after it was listed -> ConflictException, no patient/appointment/checkin (receptionist picks another doctor)', async () => {
      seats['slot-1'].bookedCount = 10;
      seats['slot-1'].status = 'full';

      await expect(service.done('t-1', { doctorId: 'doc-01', patient: { fullName: 'A' } } as any, receptionist)).rejects.toThrow(/vừa hết chỗ/);
      expect(prisma.appointment.create).not.toHaveBeenCalled();
      expect(prisma.receptionCheckin.create).not.toHaveBeenCalled();
      expect(invoiceService.generate).not.toHaveBeenCalled();
    });

    it('[A]: doctorId is required for a walk-in ticket', async () => {
      await expect(service.done('t-1', { patientId: 'p' } as any, receptionist)).rejects.toThrow(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('[N]: legacy ticket (no slotStartTime) keeps the old path: shift check by current time, no seat reserved, slotId null', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue({ ...calledTicket, slotStartTime: null });
      prisma.doctorSchedule.findMany.mockResolvedValue([
        { startTime: new Date('1970-01-01T07:30:00.000Z'), endTime: new Date('1970-01-01T11:30:00.000Z') },
      ]);

      await service.done('t-1', { doctorId: 'doc-01', patientId: 'p' } as any, receptionist);

      expect(prisma.doctorSchedule.findMany).toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.appointment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ slotId: null, seatCounted: false, appointmentTime: null }),
      });
    });
  });

  // ---------------------------------------------------------------- getAssignedNurse & getAssignedDoctor
  describe('getAssignedNurse & getAssignedDoctor', () => {
    const routedTicket = {
      ticketId: 't-1',
      ticketPrefix: 'B',
      ticketNumber: 5,
      ticketDate: new Date('2026-11-20'),
      status: 'done',
      appointmentId: 'apt-1',
      appointment: {
        priority: 'normal',
        bookingChannel: 'walk_in',
        patient: { patientId: 'pat-1', patientCode: 'BN001', fullName: 'Nguyễn Văn A' },
        doctor: { doctorId: 'doc-1', doctorCode: 'BS01', fullName: 'BS Một', title: 'BS' },
        encounter: {
          encounterId: 'enc-1',
          encounterCode: 'LK001',
          status: 'waiting_for_doctor',
          doctor: { doctorId: 'doc-2', doctorCode: 'BS02', fullName: 'BS Hai', title: 'BS' },
          triageQueueEntry: {
            queueEntryId: 'tq-1',
            queueOrder: 2,
            status: 'done',
            priority: 'normal',
            triageQueueDate: new Date('2026-11-20'),
            assignedNurseUser: {
              userId: 'nurse-1',
              email: 'nurse1@hospital.vn',
              profile: { fullName: 'Y tá A' },
            },
          },
          doctorQueueEntry: {
            queueEntryId: 'dq-1',
            queueOrder: 1,
            status: 'waiting',
            priority: 'normal',
            intakeChannel: 'walk_in',
            doctorQueueDate: new Date('2026-11-20'),
            doctor: { doctorId: 'doc-2', doctorCode: 'BS02', fullName: 'BS Hai', title: 'BS' },
          },
        },
      },
    };

    it('UTCID01 [N]: getAssignedNurse returns assigned triage nurse for the ticket', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(routedTicket);

      const res = await service.getAssignedNurse('t-1');

      expect(res).toMatchObject({
        ticketId: 't-1',
        ticketLabel: 'B005',
        encounterId: 'enc-1',
        triageAssignment: {
          queueEntryId: 'tq-1',
          nurse: { userId: 'nurse-1', email: 'nurse1@hospital.vn', fullName: 'Y tá A' },
        },
      });
    });

    it('UTCID02 [N]: getAssignedDoctor returns assigned doctor queue entry for the ticket', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(routedTicket);

      const res = await service.getAssignedDoctor('t-1');

      expect(res).toMatchObject({
        ticketId: 't-1',
        ticketLabel: 'B005',
        encounterId: 'enc-1',
        doctorAssignment: {
          queueEntryId: 'dq-1',
          doctor: { doctorId: 'doc-2', doctorCode: 'BS02', fullName: 'BS Hai', title: 'BS' },
        },
      });
    });

    it('UTCID03 [A]: both endpoints throw NotFoundException when ticket does not exist', async () => {
      prisma.queueTicket.findUnique.mockResolvedValue(null);

      await expect(service.getAssignedNurse('missing')).rejects.toThrow(NotFoundException);
      await expect(service.getAssignedDoctor('missing')).rejects.toThrow(NotFoundException);
    });
  });
});

describe('compareQueueTickets (F-04: pure FIFO by arrival time, no online priority)', () => {
  const t = (prefix: 'A' | 'B', n: number, priority?: string, issuedAt = '2026-11-20T08:00:00.000Z'): any => ({
    ticketPrefix: prefix,
    ticketNumber: n,
    issuedAt: new Date(issuedAt),
    appointment: priority ? { priority } : null,
  });
  const order = (list: any[]) => [...list].sort(compareQueueTickets).map((x) => `${x.ticketPrefix}${x.ticketNumber}`);

  it('UTCID01 [N]: a legacy A ticket issued AFTER a B ticket is NOT ahead of it any more (no online bonus)', () => {
    expect(order([t('B', 1, 'normal', '2026-11-20T08:00:00.000Z'), t('A', 5, 'normal', '2026-11-20T08:10:00.000Z')])).toEqual(['B1', 'A5']);
  });

  it('UTCID01b [B]: one second of difference decides; the earlier ticket wins whatever its prefix', () => {
    expect(order([t('A', 5, 'normal', '2026-11-20T08:00:01.000Z'), t('B', 1, 'normal', '2026-11-20T08:00:00.000Z')])).toEqual(['B1', 'A5']);
    expect(order([t('B', 1, 'normal', '2026-11-20T08:00:01.000Z'), t('A', 5, 'normal', '2026-11-20T08:00:00.000Z')])).toEqual(['A5', 'B1']);
  });

  it('UTCID02 [N]: same prefix -> FIFO by arrival time / ticket number', () => {
    expect(order([t('B', 3), t('B', 1), t('B', 2)])).toEqual(['B1', 'B2', 'B3']);
  });

  it('UTCID03 [N]: appointment.priority (urgent/emergency, out of scope) is ignored — only arrival time matters', () => {
    expect(
      order([
        t('A', 1, 'normal', '2026-11-20T08:00:00.000Z'),
        t('A', 2, 'urgent', '2026-11-20T08:05:00.000Z'),
        t('B', 1, 'emergency', '2026-11-20T08:02:00.000Z'),
      ]),
    ).toEqual(['A1', 'B1', 'A2']);
  });

  it('UTCID04 [B]: same arrival time -> lower ticketNumber first, prefix no longer matters', () => {
    expect(order([t('A', 9, 'normal', '2026-11-20T08:00:00.000Z'), t('B', 1, 'emergency', '2026-11-20T08:00:00.000Z')])).toEqual(['B1', 'A9']);
  });
}); 