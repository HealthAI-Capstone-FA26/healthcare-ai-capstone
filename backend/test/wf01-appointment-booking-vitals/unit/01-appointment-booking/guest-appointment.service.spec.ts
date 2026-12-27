import { BadRequestException, ConflictException } from '@nestjs/common';
import { GuestAppointmentService } from '../../../../src/modules/patient-flow/appointment-registration/appointment/guest-appointment.service';
import { getHospitalWallClockNow } from '../../../../src/common/utils/hospital-clock.util';

const FUTURE = new Date('2099-01-01T07:30:00.000Z');

const makeSlot = (over: Record<string, any> = {}) => ({
  slotId: 'slot-01',
  status: 'free',
  capacity: 10,
  bookedCount: 0,
  slotStartTime: FUTURE,
  slotEndTime: new Date('2099-01-01T09:30:00.000Z'),
  schedule: { doctorId: 'doc-01', status: 'active' },
  ...over,
});

const dto: any = {
  phoneNumber: '0901234567',
  email: 'guest@mail.vn',
  identityNumber: '079090001234',
  fullName: 'Nguyễn Văn A',
  dateOfBirth: '1990-01-01',
  gender: 'male',
  doctorId: 'doc-01',
  slotId: 'slot-01',
  reasonForVisit: 'Đau ngực',
};

describe('GuestAppointmentService (đặt lịch trả trước, không OTP)', () => {
  let service: GuestAppointmentService;
  let prisma: any;
  let redis: any;
  let patientService: any;
  let paymentService: any;

  beforeEach(() => {
    prisma = {
      appointmentSlot: { findUnique: jest.fn().mockResolvedValue(makeSlot()) },
      appointment: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => ({ appointmentId: 'apt-01', ...data })),
      },
      patient: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    redis = { set: jest.fn(), get: jest.fn() };
    patientService = { createDraftPatientRecord: jest.fn().mockResolvedValue({ patientId: 'pat-new' }) };
    paymentService = {
      startOnlinePrepay: jest.fn().mockResolvedValue({ invoice: { invoiceId: 'inv-01' }, payment: { type: 'payos' } }),
      createOnlinePrepayQr: jest.fn(),
    };
    service = new GuestAppointmentService(
      prisma,
      { getClient: () => redis } as any,
      { get: () => 'test-secret' } as any,
      { sendGuestAppointmentOtpMail: jest.fn() } as any,
      { upsert: jest.fn(), find: jest.fn(), delete: jest.fn(), incrementAttempts: jest.fn() } as any,
      patientService,
      paymentService,
    );
  });

  afterEach(() => jest.useRealTimers());

  it('CCCD mới -> tạo patient draft kèm CCCD, lịch pending chưa giữ chỗ, trả QR + token', async () => {
    const res = await service.book(dto);

    expect(patientService.createDraftPatientRecord).toHaveBeenCalledWith(
      expect.objectContaining({ identityNumber: '079090001234', email: 'guest@mail.vn' }),
      prisma,
    );
    expect(res).toMatchObject({ status: 'pending', seatCounted: false, patientId: 'pat-new' });
    expect(res.accessToken).toEqual(expect.any(String));
    expect(redis.set).toHaveBeenCalledWith('booking-email:apt-01', 'guest@mail.vn', 'EX', expect.any(Number));
  });

  it('đặt lịch guest không chọn doctorId -> lưu doctorId = null, vẫn tạo lịch và QR bình thường', async () => {
    const { doctorId: _omitted, ...dtoNoDoctor } = dto;
    const res = await service.book(dtoNoDoctor);

    expect(res).toMatchObject({ status: 'pending', seatCounted: false, doctorId: null, slotId: 'slot-01' });
    expect(res.accessToken).toEqual(expect.any(String));
  });

  it('CCCD + họ tên khớp (khác hoa thường, thừa khoảng trắng) -> gắn hồ sơ cũ, không ghi đè', async () => {
    prisma.patient.findUnique.mockResolvedValue({ patientId: 'pat-old', fullName: 'nguyễn  văn a ', status: 'main' });

    const res = await service.book(dto);

    expect(res.patientId).toBe('pat-old');
    expect(patientService.createDraftPatientRecord).not.toHaveBeenCalled();
    expect(prisma.patient.update).not.toHaveBeenCalled();
  });

  it('CCCD trùng nhưng tên lệch -> ConflictException, không tạo lịch', async () => {
    prisma.patient.findUnique.mockResolvedValue({ patientId: 'pat-old', fullName: 'Trần Thị B' });

    await expect(service.book(dto)).rejects.toThrow(ConflictException);
    expect(prisma.appointment.create).not.toHaveBeenCalled();
  });

  it('hai guest cùng CCCD đồng thời: bên thua trùng unique -> khớp lại 1 lần', async () => {
    prisma.patient.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ patientId: 'pat-winner', fullName: dto.fullName });
    patientService.createDraftPatientRecord.mockRejectedValueOnce(new ConflictException('Số CCCD/CMND đã được sử dụng'));

    await expect(service.book(dto)).resolves.toMatchObject({ patientId: 'pat-winner' });
  });

  it.each([
    [60, true],
    [59, false],
  ])('đặt trước giờ slot %i phút -> chấp nhận: %s', async (minutes, accepted) => {
    jest.useFakeTimers({ now: new Date('2026-11-20T03:00:00.000Z') });
    const start = new Date(getHospitalWallClockNow().getTime() + minutes * 60_000);
    prisma.appointmentSlot.findUnique.mockResolvedValue(makeSlot({ slotStartTime: start }));

    if (accepted) await expect(service.book(dto)).resolves.toBeDefined();
    else await expect(service.book(dto)).rejects.toThrow(BadRequestException);
  });

  it('tạo lại QR: token đúng thì gọi PaymentService, token sai thì từ chối', async () => {
    const { accessToken } = await service.book(dto);
    prisma.appointment.findUnique.mockResolvedValue({ appointmentId: 'apt-01' });

    await service.regeneratePaymentQr(accessToken);
    expect(paymentService.createOnlinePrepayQr).toHaveBeenCalledWith('apt-01');
    await expect(service.regeneratePaymentQr(`${accessToken}x`)).rejects.toThrow(BadRequestException);
  });
});
