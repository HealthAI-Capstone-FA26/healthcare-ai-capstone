import { ConflictException, ForbiddenException } from '@nestjs/common';
import * as otpUtil from '../../../../src/modules/identity-access/auth/common/otp.util';
import { AppointmentService } from '../../../../src/modules/patient-flow/appointment-registration/appointment/appointment.service';
import { GuestAppointmentService } from '../../../../src/modules/patient-flow/appointment-registration/appointment/guest-appointment.service';
import { PatientGender } from '../../../../src/modules/patient-flow/appointment-registration/patient/dto/create-patient.dto';
import { PaymentService } from '../../../../src/modules/payment/payment/payment.service';

describe('Online Appointment Booking + Guest Email OTP + Prepay', () => {
  const futureSlotStart = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const futureSlotEnd = new Date(Date.now() + 25 * 60 * 60 * 1000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('AppointmentService (Patient online booking — không cần OTP)', () => {
    it('createOnline đặt lịch trực tiếp -> tạo Appointment và khởi tạo prepay invoice/QR', async () => {
      const prisma: any = {
        patient: { findUnique: jest.fn() },
        appointmentSlot: { findUnique: jest.fn() },
        appointment: { findUnique: jest.fn(), create: jest.fn() },
      };
      const paymentService: any = { startOnlinePrepay: jest.fn() };
      const configService: any = {
        get: jest.fn((key: string) => (key === 'GUEST_APPOINTMENT_TOKEN_SECRET' ? 'test-secret-key' : undefined)),
      };

      const service = new AppointmentService(prisma, {} as any, paymentService, configService);

      prisma.patient.findUnique.mockResolvedValue({
        patientId: 'p-1',
        userId: 'u-1',
        email: 'patient@example.com',
      });
      prisma.appointmentSlot.findUnique.mockResolvedValue({
        slotId: 'slot-1',
        status: 'free',
        capacity: 5,
        bookedCount: 0,
        slotStartTime: futureSlotStart,
        slotEndTime: futureSlotEnd,
        schedule: { doctorId: 'doc-1', status: 'active' },
      });
      prisma.appointment.findUnique.mockResolvedValue(null);

      const createdAppt = { appointmentId: 'appt-1', appointmentCode: 'LH0001' };
      prisma.appointment.create.mockResolvedValue(createdAppt);
      const prepay = { invoice: { invoiceId: 'inv-1', status: 'pending' }, qrCode: 'qr-data' };
      paymentService.startOnlinePrepay.mockResolvedValue(prepay);

      const result = await service.createOnline(
        { patientId: 'p-1', doctorId: 'doc-1', slotId: 'slot-1', reasonForVisit: 'Khám tim' },
        { userId: 'u-1', email: 'account@example.com', permissions: [] },
      );

      expect(result.appointmentId).toBe('appt-1');
      expect(result.invoice).toEqual(prepay.invoice);
      expect(result.accessToken).toBeDefined();
      expect(paymentService.startOnlinePrepay).toHaveBeenCalledWith('appt-1');
    });
  });

  describe('GuestAppointmentService (Guest online booking — bắt buộc OTP qua email)', () => {
    function buildGuestService() {
      const prisma: any = {
        appointmentSlot: { findUnique: jest.fn() },
        patient: { findUnique: jest.fn().mockResolvedValue(null) },
        appointment: { findUnique: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(),
      };
      const redisClient = {
        incr: jest.fn().mockResolvedValue(1),
        expire: jest.fn().mockResolvedValue(1),
        set: jest.fn().mockResolvedValue('OK'),
      };
      const redis: any = { getClient: () => redisClient };
      const configService: any = {
        get: jest.fn((key: string) => {
          if (key === 'GUEST_APPOINTMENT_TOKEN_SECRET') return 'test-secret-key';
          if (key === 'OTP_EXPIRES_MINUTES') return '5';
          return undefined;
        }),
      };
      const mailService: any = { sendGuestAppointmentOtpMail: jest.fn().mockResolvedValue(undefined) };
      const guestOtpStore: any = {
        upsert: jest.fn().mockResolvedValue(undefined),
        find: jest.fn(),
        delete: jest.fn().mockResolvedValue(undefined),
        incrementAttempts: jest.fn().mockResolvedValue(undefined),
      };
      const patientService: any = {
        createDraftPatientRecord: jest.fn().mockResolvedValue({ patientId: 'draft-1' }),
      };
      const paymentService: any = { startOnlinePrepay: jest.fn() };

      const service = new GuestAppointmentService(
        prisma,
        redis,
        configService,
        mailService,
        guestOtpStore,
        patientService,
        paymentService,
      );

      return { service, prisma, mailService, guestOtpStore, paymentService };
    }

    it('requestOtp gửi OTP qua email và kiểm tra xung đột CCCD', async () => {
      const { service, prisma, mailService, guestOtpStore } = buildGuestService();
      prisma.appointmentSlot.findUnique.mockResolvedValue({
        slotId: 'slot-1',
        status: 'free',
        capacity: 5,
        bookedCount: 0,
        slotStartTime: futureSlotStart,
        slotEndTime: futureSlotEnd,
        schedule: { doctorId: 'doc-1', status: 'active' },
      });

      const res = await service.requestOtp({
        phoneNumber: '0901234567',
        email: 'guest@example.com',
        identityNumber: '079090001234',
        fullName: 'Nguyen Van A',
        dateOfBirth: '1990-01-01',
        gender: PatientGender.MALE,
        doctorId: 'doc-1',
        slotId: 'slot-1',
        reasonForVisit: 'Đau ngực',
      });

      expect(res.email).toBe('guest@example.com');
      expect(guestOtpStore.upsert).toHaveBeenCalled();
      expect(mailService.sendGuestAppointmentOtpMail).toHaveBeenCalledWith(
        'guest@example.com',
        expect.stringMatching(/^\d{6}$/),
      );

      prisma.patient.findUnique.mockResolvedValue({
        patientId: 'p-old',
        fullName: 'Tran Van B',
      });
      await expect(
        service.requestOtp({
          phoneNumber: '0901234567',
          email: 'guest@example.com',
          identityNumber: '079090001234',
          fullName: 'Nguyen Van A',
          dateOfBirth: '1990-01-01',
          gender: PatientGender.MALE,
          doctorId: 'doc-1',
          slotId: 'slot-1',
          reasonForVisit: 'Đau ngực',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('verifyOtp xác thực đúng OTP -> tạo Appointment, Invoice + PayOS prepay và trả accessToken', async () => {
      const { service, prisma, guestOtpStore, paymentService } = buildGuestService();
      const otpHash = await otpUtil.hashOtp('654321');

      guestOtpStore.find.mockResolvedValue({
        phoneNumber: '0901234567',
        email: 'guest@example.com',
        appointmentData: {
          phoneNumber: '0901234567',
          email: 'guest@example.com',
          identityNumber: '079090001234',
          fullName: 'Nguyen Van A',
          dateOfBirth: '1990-01-01',
          gender: PatientGender.MALE,
          doctorId: 'doc-1',
          slotId: 'slot-1',
          reasonForVisit: 'Đau ngực',
        },
        otpCodeHash: otpHash,
        otpExpiresAt: new Date(Date.now() + 60_000),
        attempts: 0,
      });

      prisma.appointmentSlot.findUnique.mockResolvedValue({
        slotId: 'slot-1',
        status: 'free',
        capacity: 5,
        bookedCount: 0,
        slotStartTime: futureSlotStart,
        slotEndTime: futureSlotEnd,
        schedule: { doctorId: 'doc-1', status: 'active' },
      });

      const createdAppt = { appointmentId: 'appt-g1', appointmentCode: 'LHG001' };
      prisma.$transaction.mockImplementation(async (cb: any) =>
        cb({
          patient: { findUnique: jest.fn().mockResolvedValue(null) },
          appointment: { create: jest.fn().mockResolvedValue(createdAppt) },
        }),
      );
      const prepay = { invoice: { invoiceId: 'inv-g1', status: 'pending' }, qrCode: 'qr-guest' };
      paymentService.startOnlinePrepay.mockResolvedValue(prepay);

      const result = await service.verifyOtp({
        phoneNumber: '0901234567',
        otp: '654321',
      });

      expect(result.appointmentId).toBe('appt-g1');
      expect(result.invoice).toEqual(prepay.invoice);
      expect(result.accessToken).toBeDefined();
      expect(guestOtpStore.delete).toHaveBeenCalledWith('0901234567');
      expect(paymentService.startOnlinePrepay).toHaveBeenCalledWith('appt-g1');
    });
  });

  describe('PaymentService (Guest PayOS payment)', () => {
    it('createGuestBankTransferPayment từ chối khi sai appointmentCode', async () => {
      const prisma: any = {
        appointment: {
          findUnique: jest.fn().mockResolvedValue({
            appointmentCode: 'LHG001',
            bookingChannel: 'online',
            bookedByUserId: null,
          }),
        },
      };
      const invoiceService: any = {
        findById: jest.fn().mockResolvedValue({
          invoiceId: 'inv-g1',
          invoiceCode: 'HDG001',
          appointmentId: 'appt-g1',
          status: 'pending',
          totalAmount: 200000,
          payments: [],
        }),
      };

      const service = new PaymentService(prisma, invoiceService, {} as any, {} as any, {} as any);

      await expect(
        service.createGuestBankTransferPayment({
          invoiceId: 'inv-g1',
          appointmentCode: 'WRONG_CODE',
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});
