import { BadRequestException, ForbiddenException } from '@nestjs/common';
import * as otpUtil from '../../src/modules/identity-access/auth/common/otp.util';
import { AppointmentService } from '../../src/modules/patient-flow/appointment-registration/appointment/appointment.service';
import { GuestAppointmentService } from '../../src/modules/patient-flow/appointment-registration/appointment/guest-appointment.service';
import { GuestVerifyMethod } from '../../src/modules/patient-flow/appointment-registration/appointment/dto/guest-request-otp.dto';
import { PatientGender } from '../../src/modules/patient-flow/appointment-registration/patient/dto/create-patient.dto';
import { PaymentService } from '../../src/modules/payment/payment/payment.service';

describe('Online Appointment Booking + Guest Email OTP + Invoice + Guest PayOS', () => {
  const futureSlotTime = new Date(Date.now() + 24 * 60 * 60 * 1000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('AppointmentService (Patient online booking — không cần OTP)', () => {
    it('createOnline đặt lịch trực tiếp -> tạo Appointment và Invoice cho patient', async () => {
      const prisma: any = {
        patient: { findUnique: jest.fn() },
        appointmentSlot: { findUnique: jest.fn() },
        appointment: { findUnique: jest.fn() },
        $transaction: jest.fn(),
      };
      const invoiceService: any = { generate: jest.fn() };

      const service = new AppointmentService(prisma, {} as any, {} as any, invoiceService);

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
        slotStartTime: futureSlotTime,
        schedule: { doctorId: 'doc-1' },
      });
      prisma.appointment.findUnique.mockResolvedValue(null);

      const createdAppt = { appointmentId: 'appt-1', appointmentCode: 'LH0001' };
      prisma.$transaction.mockImplementation(async (cb: any) =>
        cb({
          appointment: { create: jest.fn().mockResolvedValue(createdAppt) },
          appointmentSlot: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            update: jest.fn(),
          },
        }),
      );
      const createdInvoice = { invoiceId: 'inv-1', invoiceCode: 'HD0001', status: 'pending' };
      invoiceService.generate.mockResolvedValue(createdInvoice);

      const result = await service.createOnline(
        { patientId: 'p-1', doctorId: 'doc-1', slotId: 'slot-1', reasonForVisit: 'Khám tim' },
        { userId: 'u-1', email: 'account@example.com', permissions: [] },
      );

      expect(result).toEqual({ appointment: createdAppt, invoice: createdInvoice });
      expect(invoiceService.generate).toHaveBeenCalledWith({ appointmentId: 'appt-1' });
    });
  });

  describe('GuestAppointmentService (Guest online booking — bắt buộc OTP qua email)', () => {
    function buildGuestService() {
      const prisma: any = {
        appointmentSlot: { findUnique: jest.fn() },
        patient: { findMany: jest.fn().mockResolvedValue([]) },
        appointment: { findUnique: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(),
      };
      const redisClient = {
        incr: jest.fn().mockResolvedValue(1),
        expire: jest.fn().mockResolvedValue(1),
      };
      const redis: any = { getClient: () => redisClient };
      const configService: any = { get: jest.fn().mockReturnValue('5') };
      const mailService: any = { sendGuestAppointmentOtpMail: jest.fn().mockResolvedValue(undefined) };
      const smsService: any = { sendGuestAppointmentOtpSms: jest.fn() };
      const guestOtpStore: any = {
        upsert: jest.fn().mockResolvedValue(undefined),
        find: jest.fn(),
        delete: jest.fn().mockResolvedValue(undefined),
        incrementAttempts: jest.fn().mockResolvedValue(undefined),
      };
      const patientService: any = {
        createDraftPatientRecord: jest.fn().mockResolvedValue({ patientId: 'draft-1' }),
      };
      const invoiceService: any = { generate: jest.fn() };

      const service = new GuestAppointmentService(
        prisma,
        redis,
        configService,
        mailService,
        smsService,
        guestOtpStore,
        patientService,
        invoiceService,
      );

      return { service, prisma, mailService, smsService, guestOtpStore, invoiceService };
    }

    it('requestOtp từ chối verifyMethod = SMS (chỉ hỗ trợ email)', async () => {
      const { service } = buildGuestService();

      await expect(
        service.requestOtp({
          phoneNumber: '0901234567',
          email: 'guest@example.com',
          fullName: 'Nguyen Van A',
          dateOfBirth: '1990-01-01',
          gender: PatientGender.MALE,
          doctorId: 'doc-1',
          slotId: 'slot-1',
          verifyMethod: GuestVerifyMethod.SMS,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('verifyOtp xác thực đúng OTP -> tạo Appointment và Invoice cho guest', async () => {
      const { service, prisma, guestOtpStore, invoiceService } = buildGuestService();
      const otpHash = await otpUtil.hashOtp('654321');

      guestOtpStore.find.mockResolvedValue({
        phoneNumber: '0901234567',
        email: 'guest@example.com',
        appointmentData: {
          phoneNumber: '0901234567',
          email: 'guest@example.com',
          fullName: 'Nguyen Van A',
          dateOfBirth: '1990-01-01',
          gender: PatientGender.MALE,
          doctorId: 'doc-1',
          slotId: 'slot-1',
          verifyMethod: GuestVerifyMethod.EMAIL,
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
        slotStartTime: futureSlotTime,
        schedule: { doctorId: 'doc-1' },
      });

      const createdAppt = { appointmentId: 'appt-g1', appointmentCode: 'LHG001' };
      prisma.$transaction.mockImplementation(async (cb: any) =>
        cb({
          patient: { findMany: jest.fn().mockResolvedValue([]) },
          appointment: { create: jest.fn().mockResolvedValue(createdAppt) },
          appointmentSlot: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            update: jest.fn(),
          },
        }),
      );
      const createdInvoice = { invoiceId: 'inv-g1', invoiceCode: 'HDG001', status: 'pending' };
      invoiceService.generate.mockResolvedValue(createdInvoice);

      const result = await service.verifyOtp({
        phoneNumber: '0901234567',
        otp: '654321',
      });

      expect(result).toEqual({ appointment: createdAppt, invoice: createdInvoice });
      expect(guestOtpStore.delete).toHaveBeenCalledWith('0901234567');
      expect(invoiceService.generate).toHaveBeenCalledWith({ appointmentId: 'appt-g1' });
    });
  });

  describe('PaymentService (Guest PayOS payment)', () => {
    it('createGuestBankTransferPayment tạo link PayOS khi đúng invoiceId + appointmentCode của guest', async () => {
      const prisma: any = {
        appointment: {
          findUnique: jest.fn().mockResolvedValue({
            appointmentCode: 'LHG001',
            bookingChannel: 'online',
            bookedByUserId: null,
          }),
        },
        payment: {
          create: jest.fn().mockResolvedValue({ paymentId: 'pay-1' }),
          update: jest.fn(),
        },
        paymentGatewayTransaction: { create: jest.fn().mockResolvedValue({}) },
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
      const paymentGateway: any = {
        createPaymentLink: jest.fn().mockResolvedValue({
          checkoutUrl: 'https://pay.payos.vn/web/123',
          paymentLinkId: 'plink-1',
          qrCode: '000201010212...',
        }),
      };
      const configService: any = { get: jest.fn().mockReturnValue('') };

      const service = new PaymentService(prisma, invoiceService, {} as any, configService, paymentGateway);

      const res = await service.createGuestBankTransferPayment({
        invoiceId: 'inv-g1',
        appointmentCode: 'LHG001',
      });

      expect(res.paymentId).toBe('pay-1');
      expect(res.checkoutUrl).toBe('https://pay.payos.vn/web/123');

      await expect(
        service.createGuestBankTransferPayment({
          invoiceId: 'inv-g1',
          appointmentCode: 'WRONG_CODE',
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});
