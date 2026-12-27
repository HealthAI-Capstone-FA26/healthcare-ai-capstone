import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppointmentService } from '../../../../src/modules/patient-flow/appointment-registration/appointment/appointment.service';
import { getHospitalWallClockNow } from '../../../../src/common/utils/hospital-clock.util';
import { installFakeSlotSeat } from '../../../common/fake-slot-seat';

const FUTURE = new Date('2099-01-01T08:00:00.000Z');
const PAST = new Date('2000-01-01T08:00:00.000Z');

const makeSlot = (over: Record<string, any> = {}) => ({
  slotId: 'slot-01',
  status: 'free',
  capacity: 1,
  bookedCount: 0,
  slotStartTime: FUTURE,
  slotEndTime: new Date('2099-01-01T10:00:00.000Z'),
  schedule: { doctorId: 'doc-01' },
  ...over,
});

describe('AppointmentService (F-03 Book appointment / F-04 check-in)', () => {
  let service: AppointmentService;
  let prisma: any;
  let patientService: any;
  let paymentService: any;

  beforeEach(() => {
    prisma = {
      patient: { findUnique: jest.fn(), findMany: jest.fn() },
      appointmentSlot: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
      appointment: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
      queueTicket: { findUnique: jest.fn() },
      user: { findFirst: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    patientService = {};
    paymentService = {
      startOnlinePrepay: jest.fn().mockResolvedValue({ invoice: { invoiceId: 'inv-01' }, payment: { type: 'payos' } }),
    };
    const configService: any = { get: () => 'test-secret' };
    service = new AppointmentService(prisma, patientService, paymentService, configService);
  });

  afterEach(() => jest.useRealTimers());

  // Đặt slot cho findUnique VÀ dựng "DB giả" cùng trạng thái cho reserveSlotSeat/releaseSlotSeat ($queryRaw).
  const setSlot = (over: Record<string, any> = {}) => {
    const slot = makeSlot(over);
    prisma.appointmentSlot.findUnique.mockResolvedValue(slot);
    return installFakeSlotSeat(prisma, {
      [slot.slotId]: { capacity: slot.capacity, bookedCount: slot.bookedCount, status: slot.status },
    });
  };

  // ---------------------------------------------------------------- createOnline
  describe('createOnline', () => {
    const dto: any = { patientId: 'pat-01', doctorId: 'doc-01', slotId: 'slot-01', reasonForVisit: 'Đau ngực' };
    const user: any = { userId: 'user-01', permissions: [] };

    beforeEach(() => {
      prisma.patient.findUnique.mockResolvedValue({ patientId: 'pat-01', userId: 'user-01' });
      prisma.appointment.create.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-01', ...data }));
    });

    it('UTCID01 [N]: tạo lịch pending CHƯA giữ chỗ, rồi lập invoice + QR, trả accessToken', async () => {
      const slots = setSlot({ capacity: 2, bookedCount: 0 });

      const result = await service.createOnline(dto, user);

      expect(result).toMatchObject({ status: 'pending', bookingChannel: 'online', patientId: 'pat-01', bookedByUserId: 'user-01', seatCounted: false });
      expect(result.payment).toEqual({ type: 'payos' });
      expect(result.accessToken).toEqual(expect.any(String));
      expect(paymentService.startOnlinePrepay).toHaveBeenCalledWith('apt-01');
      expect(slots['slot-01'].bookedCount).toBe(0);
    });

    it('UTCID01b [N]: tạo lịch online không chọn doctorId -> lưu doctorId = null', async () => {
      setSlot({ capacity: 2, bookedCount: 0 });
      const dtoNoDoctor: any = { patientId: 'pat-01', slotId: 'slot-01', reasonForVisit: 'Đau ngực' };

      const result = await service.createOnline(dtoNoDoctor, user);

      expect(result).toMatchObject({
        status: 'pending',
        bookingChannel: 'online',
        patientId: 'pat-01',
        doctorId: null,
        slotId: 'slot-01',
        seatCounted: false,
      });
      expect(paymentService.startOnlinePrepay).toHaveBeenCalledWith('apt-01');
    });

    it('UTCID03 [A]: throws NotFoundException when patient profile does not exist', async () => {
      prisma.patient.findUnique.mockResolvedValue(null);

      await expect(service.createOnline(dto, user)).rejects.toThrow(NotFoundException);
      expect(prisma.appointment.create).not.toHaveBeenCalled();
    });

    it('UTCID04 [A]: throws ForbiddenException when patient profile is not linked to the current account', async () => {
      prisma.patient.findUnique.mockResolvedValue({ patientId: 'pat-01', userId: 'someone-else' });

      await expect(service.createOnline(dto, user)).rejects.toThrow(ForbiddenException);
      expect(prisma.appointment.create).not.toHaveBeenCalled();
    });

    it('UTCID05 [A]: a full slot cannot be selected -> BadRequestException, nothing created', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ status: 'full', bookedCount: 1 }));

      await expect(service.createOnline(dto, user)).rejects.toThrow(BadRequestException);
      expect(prisma.appointment.create).not.toHaveBeenCalled();
    });

    it('UTCID06 [A]: slot belonging to another doctor is rejected', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ schedule: { doctorId: 'doc-99' } }));

      await expect(service.createOnline(dto, user)).rejects.toThrow(BadRequestException);
    });

    it('[A]: slot of a cancelled doctor schedule is rejected, nothing created', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ schedule: { doctorId: 'doc-01', status: 'cancelled' } }));

      await expect(service.createOnline(dto, user)).rejects.toThrow(BadRequestException);
      expect(prisma.appointment.create).not.toHaveBeenCalled();
    });

    it('UTCID08 [A]: slot that already started in the past is rejected', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ slotStartTime: PAST }));

      await expect(service.createOnline(dto, user)).rejects.toThrow(BadRequestException);
    });

    it('UTCID09 [B]: còn đúng 60 phút thì đặt được, còn 59 phút thì bị từ chối', async () => {
      jest.useFakeTimers({ now: new Date('2026-11-20T03:00:00.000Z') });
      const now = getHospitalWallClockNow().getTime();

      setSlot({ slotStartTime: new Date(now + 59 * 60_000), capacity: 2 });
      await expect(service.createOnline(dto, user)).rejects.toThrow(BadRequestException);

      setSlot({ slotStartTime: new Date(now + 60 * 60_000), capacity: 2 });
      await expect(service.createOnline(dto, user)).resolves.toMatchObject({ status: 'pending' });
    });
  });

  // ---------------------------------------------------------------- confirm
  describe('confirm', () => {
    it('UTCID01 [N]: pending -> confirmed (non-online) when at least one active nurse exists', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ appointmentId: 'apt-01', bookingChannel: 'walk_in', status: 'pending' });
      prisma.user.findFirst.mockResolvedValue({ userId: 'nurse-01' });
      prisma.appointment.update.mockResolvedValue({ appointmentId: 'apt-01', status: 'confirmed' });

      const result = await service.confirm('apt-01');

      expect(result.status).toBe('confirmed');
      expect(prisma.appointment.update).toHaveBeenCalledWith({ where: { appointmentId: 'apt-01' }, data: { status: 'confirmed' } });
    });

    it('UTCID01b [A]: rejects online appointments (online must be confirmed via payment or stuck-payment API)', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ appointmentId: 'apt-01', bookingChannel: 'online', status: 'pending' });

      await expect(service.confirm('apt-01')).rejects.toThrow(BadRequestException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('UTCID02 [A]: blocked when no active nurse exists', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ appointmentId: 'apt-01', bookingChannel: 'walk_in', status: 'pending' });
      prisma.user.findFirst.mockResolvedValue(null);

      await expect(service.confirm('apt-01')).rejects.toThrow(BadRequestException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('UTCID03 [A]: invalid transition checked_in -> confirmed is rejected', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ appointmentId: 'apt-01', bookingChannel: 'walk_in', status: 'checked_in' });
      prisma.user.findFirst.mockResolvedValue({ userId: 'nurse-01' });

      await expect(service.confirm('apt-01')).rejects.toThrow(BadRequestException);
    });

    it('UTCID04 [A]: unknown appointment -> NotFoundException', async () => {
      prisma.appointment.findUnique.mockResolvedValue(null);

      await expect(service.confirm('nope')).rejects.toThrow(NotFoundException);
    });
  });

  // ---------------------------------------------------------------- cancel
  describe('cancel', () => {
    const appt = { appointmentId: 'apt-01', status: 'confirmed', slotId: 'slot-01', bookedByUserId: 'user-01', seatCounted: true };

    it('UTCID01 [N]: owner cancels (seatCounted = true) -> cancelled, seatCounted reset, slot bookedCount -1 and reopened (free)', async () => {
      prisma.appointment.findUnique.mockResolvedValue(appt);
      prisma.appointment.update.mockResolvedValue({ ...appt, status: 'cancelled' });
      const slots = installFakeSlotSeat(prisma, { 'slot-01': { capacity: 1, bookedCount: 1, status: 'full' } });

      const result = await service.cancel('apt-01', { cancelReason: 'Bận' } as any, { userId: 'user-01', permissions: [] } as any);

      expect(result.status).toBe('cancelled');
      expect(slots['slot-01']).toMatchObject({ bookedCount: 0, status: 'free' });
      expect(prisma.appointment.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'cancelled', seatCounted: false }) }),
      );
    });

    it('[N]: cancel with seatCounted = false (chưa giữ chỗ) -> không đụng bookedCount của slot', async () => {
      const unpaid = { ...appt, status: 'pending', seatCounted: false };
      prisma.appointment.findUnique.mockResolvedValue(unpaid);
      prisma.appointment.update.mockResolvedValue({ ...unpaid, status: 'cancelled' });
      const slots = installFakeSlotSeat(prisma, { 'slot-01': { capacity: 10, bookedCount: 4, status: 'free' } });

      await service.cancel('apt-01', { cancelReason: 'Bận' } as any, { userId: 'user-01', permissions: [] } as any);

      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(slots['slot-01']).toMatchObject({ bookedCount: 4, status: 'free' });
    });

    it('[B]: cancelling never pushes bookedCount below 0 and keeps a blocked slot blocked', async () => {
      prisma.appointment.findUnique.mockResolvedValue(appt);
      prisma.appointment.update.mockResolvedValue({ ...appt, status: 'cancelled' });
      const slots = installFakeSlotSeat(prisma, { 'slot-01': { capacity: 1, bookedCount: 0, status: 'blocked' } });

      await service.cancel('apt-01', { cancelReason: 'Bận' } as any, { userId: 'user-01', permissions: [] } as any);

      expect(slots['slot-01']).toMatchObject({ bookedCount: 0, status: 'blocked' });
    });

    it('UTCID02 [N]: staff with appointment:update:all can cancel any appointment', async () => {
      prisma.appointment.findUnique.mockResolvedValue(appt);
      prisma.appointment.update.mockResolvedValue({ ...appt, status: 'cancelled' });
      installFakeSlotSeat(prisma, { 'slot-01': { capacity: 1, bookedCount: 1, status: 'full' } });

      await expect(
        service.cancel('apt-01', { cancelReason: 'x' } as any, { userId: 'staff', permissions: ['appointment:update:all'] } as any),
      ).resolves.toMatchObject({ status: 'cancelled' });
    });

    it('UTCID03 [A]: a patient cannot cancel an appointment booked by someone else', async () => {
      prisma.appointment.findUnique.mockResolvedValue(appt);

      await expect(
        service.cancel('apt-01', { cancelReason: 'x' } as any, { userId: 'other', permissions: [] } as any),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('UTCID04 [A]: checked_in appointment cannot be cancelled', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ ...appt, status: 'checked_in' });

      await expect(
        service.cancel('apt-01', { cancelReason: 'x' } as any, { userId: 'user-01', permissions: [] } as any),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ---------------------------------------------------------------- rescheduleFollowUp (F-14)
  describe('rescheduleFollowUp', () => {
    const followUp = {
      appointmentId: 'apt-01',
      appointmentType: 'follow_up',
      status: 'confirmed',
      doctorId: 'doc-01',
      slotId: 'slot-old',
      seatCounted: true,
      patient: { userId: 'user-01' },
    };
    const owner: any = { userId: 'user-01', permissions: [] };

    beforeEach(() => {
      prisma.appointment.findUnique.mockResolvedValue(followUp);
      prisma.appointment.update.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-01', ...data }));
    });

    it('UTCID01 [N]: owner moves follow-up to a new slot -> old slot released, new slot reserved', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ slotId: 'slot-new', capacity: 3 }));
      const slots = installFakeSlotSeat(prisma, {
        'slot-old': { capacity: 1, bookedCount: 1, status: 'full' },
        'slot-new': { capacity: 3, bookedCount: 0, status: 'free' },
      });

      const result = await service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner);

      expect(slots['slot-old']).toMatchObject({ bookedCount: 0, status: 'free' });
      expect(slots['slot-new']).toMatchObject({ bookedCount: 1, status: 'free' });
      expect(result.slotId).toBe('slot-new');
      expect(result.seatCounted).toBe(true);
    });

    it('UTCID02 [B]: taking the last seat of the new slot marks it full', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ slotId: 'slot-new', capacity: 1, bookedCount: 0 }));
      const slots = installFakeSlotSeat(prisma, {
        'slot-old': { capacity: 3, bookedCount: 1, status: 'free' },
        'slot-new': { capacity: 1, bookedCount: 0, status: 'free' },
      });

      await service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner);

      expect(slots['slot-new']).toMatchObject({ bookedCount: 1, status: 'full' });
    });

    it('[N]: follow-up with seatCounted = false -> old slot NOT released, new slot reserved and seatCounted = true', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ ...followUp, seatCounted: false });
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ slotId: 'slot-new', capacity: 3 }));
      const slots = installFakeSlotSeat(prisma, {
        'slot-old': { capacity: 3, bookedCount: 2, status: 'free' },
        'slot-new': { capacity: 3, bookedCount: 0, status: 'free' },
      });

      const result = await service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner);

      expect(slots['slot-old']).toMatchObject({ bookedCount: 2 });
      expect(slots['slot-new']).toMatchObject({ bookedCount: 1 });
      expect(result.seatCounted).toBe(true);
    });

    it('[A]: new slot lost to a concurrent booking -> ConflictException (whole transaction aborted)', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ slotId: 'slot-new', capacity: 1, bookedCount: 0 }));
      installFakeSlotSeat(prisma, {
        'slot-old': { capacity: 3, bookedCount: 1, status: 'free' },
        'slot-new': { capacity: 1, bookedCount: 1, status: 'full' },
      });

      await expect(service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner)).rejects.toThrow(ConflictException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('[N]: reschedule by date only (no slot) -> old seat released, appointment no longer holds a seat', async () => {
      const slots = installFakeSlotSeat(prisma, { 'slot-old': { capacity: 3, bookedCount: 2, status: 'free' } });

      const result = await service.rescheduleFollowUp('apt-01', { appointmentDate: '2099-02-01' } as any, owner);

      expect(slots['slot-old']).toMatchObject({ bookedCount: 1 });
      expect(result).toMatchObject({ slotId: null, seatCounted: false });
    });

    it('UTCID03 [A]: only follow_up appointments can be rescheduled by the patient', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ ...followUp, appointmentType: 'regular' });

      await expect(service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner)).rejects.toThrow(BadRequestException);
    });

    it('UTCID04 [A]: a patient can reschedule only their own follow-up -> ForbiddenException', async () => {
      await expect(
        service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, { userId: 'stranger', permissions: [] } as any),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.appointment.create).not.toHaveBeenCalled();
    });

    it('UTCID05 [A]: checked_in follow-up can no longer be rescheduled', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ ...followUp, status: 'checked_in' });

      await expect(service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner)).rejects.toThrow(BadRequestException);
    });

    it('UTCID06 [A]: neither slotId nor appointmentDate provided -> BadRequestException', async () => {
      await expect(service.rescheduleFollowUp('apt-01', {} as any, owner)).rejects.toThrow(BadRequestException);
    });

    it('UTCID07 [A]: new slot already full -> BadRequestException, old slot untouched', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ slotId: 'slot-new', status: 'full' }));

      await expect(service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner)).rejects.toThrow(BadRequestException);
      expect(prisma.appointmentSlot.update).not.toHaveBeenCalled();
    });

    it('UTCID08 [A]: new slot of a different doctor is rejected', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ slotId: 'slot-new', schedule: { doctorId: 'doc-99' } }));

      await expect(service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner)).rejects.toThrow(BadRequestException);
    });

    it('[A]: new slot of a cancelled doctor schedule is rejected, old slot untouched', async () => {
      prisma.appointmentSlot.findUnique.mockResolvedValue(
        makeSlot({ slotId: 'slot-new', schedule: { doctorId: 'doc-01', status: 'cancelled' } }),
      );

      await expect(service.rescheduleFollowUp('apt-01', { slotId: 'slot-new' } as any, owner)).rejects.toThrow(BadRequestException);
      expect(prisma.appointmentSlot.update).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------- P0 security fixes
  describe('P0 security guards (findById ownership & createOnline priority)', () => {
    it('findById: chặn bệnh nhân xem lịch hẹn của người khác (403 Forbidden)', async () => {
      prisma.appointment.findUnique.mockResolvedValue({
        appointmentId: 'apt-other',
        bookedByUserId: 'user-owner',
        patient: { userId: 'user-owner' },
      });

      await expect(
        service.findById('apt-other', { userId: 'user-stranger', permissions: ['appointment:read:own'] } as any),
      ).rejects.toThrow(ForbiddenException);
    });

    it('findById: cho phép chủ lịch hẹn và nhân viên (READ:ALL) xem lịch hẹn', async () => {
      const appt = {
        appointmentId: 'apt-01',
        bookedByUserId: 'user-owner',
        patient: { userId: 'user-owner' },
      };
      prisma.appointment.findUnique.mockResolvedValue(appt);

      await expect(
        service.findById('apt-01', { userId: 'user-owner', permissions: ['appointment:read:own'] } as any),
      ).resolves.toEqual(appt);

      await expect(
        service.findById('apt-01', { userId: 'reception-01', permissions: ['appointment:read:all'] } as any),
      ).resolves.toEqual(appt);
    });

    it('createOnline: ép priority về normal nếu bệnh nhân tự gửi emergency', async () => {
      prisma.patient.findUnique.mockResolvedValue({ patientId: 'pat-01', userId: 'user-01' });
      setSlot({ capacity: 2, bookedCount: 0 });
      prisma.appointment.create.mockImplementation(async ({ data }: any) => ({ appointmentId: 'apt-01', ...data }));

      const res = await service.createOnline(
        { patientId: 'pat-01', doctorId: 'doc-01', slotId: 'slot-01', priority: 'emergency' } as any,
        { userId: 'user-01', permissions: ['appointment:create:own'] } as any,
      );

      expect(res.priority).toBe('normal');
    });
  });

  // ---------------------------------------------------------------- saveIntakeDraft (PATCH /appointments/:id/intake-draft)
  describe('saveIntakeDraft', () => {
    it('UTCID01 [N]: lưu nháp dữ liệu tiếp đón vào pendingIntakeData', async () => {
      const intakeData = {
        chiefComplaint: { reasonForVisit: 'Đau ngực nhẹ' },
        identityVerification: { identityNumber: '079200012345' },
      };
      prisma.appointment.findUnique.mockResolvedValue({ appointmentId: 'apt-01' });
      prisma.appointment.update.mockResolvedValue({ appointmentId: 'apt-01', pendingIntakeData: intakeData });

      const result = await service.saveIntakeDraft('apt-01', intakeData);

      expect(prisma.appointment.update).toHaveBeenCalledWith({
        where: { appointmentId: 'apt-01' },
        data: { pendingIntakeData: intakeData },
        select: { appointmentId: true, pendingIntakeData: true },
      });
      expect(result).toEqual({ appointmentId: 'apt-01', pendingIntakeData: intakeData });
    });

    it('UTCID02 [N]: truyền null hoặc undefined -> xoá pendingIntakeData bằng Prisma.DbNull', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ appointmentId: 'apt-01' });
      prisma.appointment.update.mockResolvedValue({ appointmentId: 'apt-01', pendingIntakeData: null });

      const resNull = await service.saveIntakeDraft('apt-01', null);
      expect(prisma.appointment.update).toHaveBeenLastCalledWith({
        where: { appointmentId: 'apt-01' },
        data: { pendingIntakeData: Prisma.DbNull },
        select: { appointmentId: true, pendingIntakeData: true },
      });
      expect(resNull.pendingIntakeData).toBeNull();

      await service.saveIntakeDraft('apt-01', undefined);
      expect(prisma.appointment.update).toHaveBeenLastCalledWith({
        where: { appointmentId: 'apt-01' },
        data: { pendingIntakeData: Prisma.DbNull },
        select: { appointmentId: true, pendingIntakeData: true },
      });
    });

    it('UTCID03 [A]: lịch hẹn không tồn tại -> NotFoundException, không gọi update', async () => {
      prisma.appointment.findUnique.mockResolvedValue(null);

      await expect(service.saveIntakeDraft('apt-missing', { foo: 'bar' })).rejects.toThrow(NotFoundException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('UTCID04 [A]: dữ liệu nháp vượt quá 512KB -> BadRequestException, không gọi update', async () => {
      prisma.appointment.findUnique.mockResolvedValue({ appointmentId: 'apt-01' });
      const oversized = { payload: 'x'.repeat(512_001) };

      await expect(service.saveIntakeDraft('apt-01', oversized)).rejects.toThrow(BadRequestException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });
  });
});
