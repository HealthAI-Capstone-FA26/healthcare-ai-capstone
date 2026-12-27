import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  STUCK_PAYMENT_REJECTED_EVENT,
  StuckPaymentService,
  UNPAID_EXPIRED_CANCEL_REASON,
} from '../../../../src/modules/patient-flow/appointment-registration/appointment/stuck-payment.service';
import { GUEST_TOKEN_SECRET_ENV, signGuestToken } from '../../../../src/common/utils/guest-token.util';
import { PREPAID_APPOINTMENT_CONFIRMED_EVENT } from '../../../../src/modules/payment/payment/events/prepaid-appointment-confirmed.event';
import * as uploadConfig from '../../../../src/common/configs/upload.config';
import * as slotSeatUtil from '../../../../src/common/utils/slot-seat.util';
import * as hospitalClock from '../../../../src/common/utils/hospital-clock.util';

const SECRET = 'test-guest-token-secret-phase4';
const NOW = new Date('2026-12-15T10:00:00.000Z');
const FUTURE_SLOT_START = new Date('2026-12-15T11:30:00.000Z');
const FUTURE_SLOT_END = new Date('2026-12-15T13:30:00.000Z');
const PAST_SLOT_END = new Date('2026-12-15T09:30:00.000Z');

const receptionist: any = { userId: 'rec-01', email: 'rec@hospital.vn', permissions: ['appointment:update:all'] };

describe('StuckPaymentService (Phase 4 — xử lý thanh toán online bị kẹt)', () => {
  let service: StuckPaymentService;
  let prisma: any;
  let configService: any;
  let invoiceService: any;
  let paymentService: any;
  let eventEmitter: any;
  let auditLog: any;

  const mockFile = (mimetype = 'image/png'): Express.Multer.File =>
    ({
      originalname: 'proof.png',
      mimetype,
      size: 1024,
      buffer: Buffer.from('fake-image'),
    }) as any;

  beforeEach(() => {
    jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(NOW);
    jest.spyOn(uploadConfig, 'uploadImageToS3').mockResolvedValue({
      bucket: 'capstone',
      objectName: 'payment-proofs/12345.png',
    });
    jest.spyOn(uploadConfig, 'buildS3PublicUrl').mockReturnValue('https://cdn.test/payment-proofs/12345.png');
    jest.spyOn(slotSeatUtil, 'reserveSlotSeat').mockResolvedValue({
      slotId: 'slot-1',
      bookedCount: 1,
      capacity: 10,
      status: 'free',
    });

    prisma = {
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      appointment: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      appointmentSlot: {
        findUnique: jest.fn(),
      },
      payment: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ paymentId: 'pay-new' }),
      },
      invoice: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    configService = {
      get: jest.fn((key: string) => (key === GUEST_TOKEN_SECRET_ENV ? SECRET : undefined)),
    };
    invoiceService = {
      markPaidIfSettled: jest.fn().mockResolvedValue({}),
    };
    paymentService = {
      cancelPendingLinksForSlot: jest.fn().mockResolvedValue(undefined),
      cancelPendingLinksForAppointment: jest.fn().mockResolvedValue(undefined),
    };
    eventEmitter = {
      emit: jest.fn(),
    };
    auditLog = {
      record: jest.fn().mockResolvedValue(undefined),
    };

    service = new StuckPaymentService(
      prisma,
      configService,
      invoiceService,
      paymentService,
      eventEmitter,
      auditLog,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ---------------------------------------------------------------- uploadPaymentProof
  describe('uploadPaymentProof', () => {
    it('uploads valid PNG proof using valid HMAC token and allows re-upload', async () => {
      const token = signGuestToken('apt-1', new Date(FUTURE_SLOT_END.getTime() + 7 * 86400_000), SECRET);
      prisma.appointment.findUnique.mockResolvedValue({
        appointmentId: 'apt-1',
        bookingChannel: 'online',
        status: 'pending',
        seatCounted: false,
        cancelReason: null,
        slot: { slotEndTime: FUTURE_SLOT_END },
      });
      prisma.appointment.update.mockResolvedValue({
        appointmentId: 'apt-1',
        appointmentCode: 'LH001',
        status: 'pending',
        paymentProofUrl: 'https://cdn.test/payment-proofs/12345.png',
        paymentProofReason: 'Chuyển khoản QR bị kẹt',
        paymentProofUploadedAt: NOW,
      });

      const res = await service.uploadPaymentProof({ token, reason: 'Chuyển khoản QR bị kẹt' }, mockFile('image/png'));

      expect(res.paymentProofUrl).toBe('https://cdn.test/payment-proofs/12345.png');
      expect(uploadConfig.uploadImageToS3).toHaveBeenCalledWith(expect.anything(), 'payment-proofs');
    });

    it('allows upload on unpaid_expired cancelled appointment within 30 minutes after slot end', async () => {
      const slotEnded20MinsAgo = new Date(NOW.getTime() - 20 * 60_000);
      const token = signGuestToken('apt-2', new Date(slotEnded20MinsAgo.getTime() + 30 * 60_000), SECRET);
      prisma.appointment.findUnique.mockResolvedValue({
        appointmentId: 'apt-2',
        bookingChannel: 'online',
        status: 'cancelled',
        seatCounted: false,
        cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
        slot: { slotEndTime: slotEnded20MinsAgo },
      });
      prisma.appointment.update.mockResolvedValue({
        appointmentId: 'apt-2',
        paymentProofUrl: 'https://cdn.test/payment-proofs/12345.png',
      });

      await expect(service.uploadPaymentProof({ token }, mockFile('image/webp'))).resolves.toBeDefined();
    });

    it('rejects upload on unpaid_expired cancelled appointment after 30 minutes from slot end', async () => {
      const slotEnded31MinsAgo = new Date(NOW.getTime() - 31 * 60_000);
      const token = signGuestToken('apt-2-late', new Date(NOW.getTime() + 60_000), SECRET);
      prisma.appointment.findUnique.mockResolvedValue({
        appointmentId: 'apt-2-late',
        bookingChannel: 'online',
        status: 'cancelled',
        seatCounted: false,
        cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
        slot: { slotEndTime: slotEnded31MinsAgo },
      });

      await expect(service.uploadPaymentProof({ token }, mockFile('image/png'))).rejects.toThrow(BadRequestException);
    });

    it('rejects unsupported file mime type (e.g. image/gif or application/pdf)', async () => {
      const token = signGuestToken('apt-1', new Date(FUTURE_SLOT_END.getTime() + 7 * 86400_000), SECRET);

      await expect(service.uploadPaymentProof({ token }, mockFile('image/gif'))).rejects.toThrow(BadRequestException);
      await expect(service.uploadPaymentProof({ token }, mockFile('application/pdf'))).rejects.toThrow(BadRequestException);
    });

    it('rejects invalid or expired token', async () => {
      const expiredToken = signGuestToken('apt-1', new Date(NOW.getTime() - 1000), SECRET);

      await expect(service.uploadPaymentProof({ token: 'bad.token' }, mockFile())).rejects.toThrow(BadRequestException);
      await expect(service.uploadPaymentProof({ token: expiredToken }, mockFile())).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when appointment does not exist', async () => {
      const token = signGuestToken('missing', new Date(FUTURE_SLOT_END.getTime() + 7 * 86400_000), SECRET);
      prisma.appointment.findUnique.mockResolvedValue(null);

      await expect(service.uploadPaymentProof({ token }, mockFile())).rejects.toThrow(NotFoundException);
    });
  });

  // ---------------------------------------------------------------- confirmStuckPayment
  describe('confirmStuckPayment', () => {
    const baseStuckAppt = {
      appointmentId: 'apt-1',
      patientId: 'pat-1',
      doctorId: 'doc-1',
      slotId: 'slot-1',
      bookingChannel: 'online',
      status: 'pending',
      seatCounted: false,
      cancelReason: null,
      slot: { slotId: 'slot-1', slotEndTime: FUTURE_SLOT_END, schedule: { status: 'active' } },
      invoices: [{ invoiceId: 'inv-1', totalAmount: 200000, payments: [] }],
    };

    it('confirms stuck payment, reserves seat, creates bank_transfer payment, emits mail event, cancels pending links if full, and records audit', async () => {
      prisma.appointment.findUnique.mockResolvedValue(baseStuckAppt);
      prisma.appointmentSlot.findUnique.mockResolvedValue(baseStuckAppt.slot);
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({ ...baseStuckAppt, status: 'confirmed', seatCounted: true });
      jest.spyOn(slotSeatUtil, 'reserveSlotSeat').mockResolvedValue({
        slotId: 'slot-1',
        bookedCount: 10,
        capacity: 10,
        status: 'full',
      });

      const res = await service.confirmStuckPayment('apt-1', receptionist);

      expect(res.status).toBe('confirmed');
      expect(slotSeatUtil.reserveSlotSeat).toHaveBeenCalledWith(prisma, 'slot-1');
      expect(prisma.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            invoiceId: 'inv-1',
            paymentMethod: 'bank_transfer',
            status: 'success',
            receivedByUserId: 'rec-01',
          }),
        }),
      );
      expect(invoiceService.markPaidIfSettled).toHaveBeenCalledWith('inv-1');
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        PREPAID_APPOINTMENT_CONFIRMED_EVENT,
        expect.objectContaining({ appointmentId: 'apt-1', invoiceId: 'inv-1' }),
      );
      expect(paymentService.cancelPendingLinksForSlot).toHaveBeenCalledWith('slot-1');
      expect(auditLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'rec-01',
          resourceId: 'apt-1',
          changes: expect.objectContaining({ action: 'stuck_payment_confirm' }),
        }),
      );
    });

    it('does NOT create duplicate Payment when invoice already has a success Payment', async () => {
      prisma.appointment.findUnique.mockResolvedValue(baseStuckAppt);
      prisma.appointmentSlot.findUnique.mockResolvedValue(baseStuckAppt.slot);
      prisma.payment.findFirst.mockResolvedValue({ paymentId: 'pay-existing' });
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({ ...baseStuckAppt, status: 'confirmed', seatCounted: true });

      await service.confirmStuckPayment('apt-1', receptionist);

      expect(prisma.payment.create).not.toHaveBeenCalled();
    });

    it('rejects with SLOT_EXPIRED and does NOT call reserveSlotSeat when slot has already ended', async () => {
      prisma.appointment.findUnique.mockResolvedValue({
        ...baseStuckAppt,
        slot: { slotId: 'slot-1', slotEndTime: PAST_SLOT_END, schedule: { status: 'active' } },
      });

      await expect(service.confirmStuckPayment('apt-1', receptionist)).rejects.toThrow(BadRequestException);
      expect(slotSeatUtil.reserveSlotSeat).not.toHaveBeenCalled();
    });

    it('throws ConflictException (SLOT_FULL) when reserveSlotSeat returns null', async () => {
      prisma.appointment.findUnique.mockResolvedValue(baseStuckAppt);
      prisma.appointmentSlot.findUnique.mockResolvedValue(baseStuckAppt.slot);
      jest.spyOn(slotSeatUtil, 'reserveSlotSeat').mockResolvedValue(null);

      await expect(service.confirmStuckPayment('apt-1', receptionist)).rejects.toThrow(ConflictException);
    });

    it('handles two receptionists confirming concurrently: one succeeds, one gets ConflictException', async () => {
      prisma.appointment.findUnique.mockResolvedValue(baseStuckAppt);
      prisma.appointmentSlot.findUnique.mockResolvedValue(baseStuckAppt.slot);
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({ ...baseStuckAppt, status: 'confirmed', seatCounted: true });
      prisma.appointment.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const results = await Promise.allSettled([
        service.confirmStuckPayment('apt-1', receptionist),
        service.confirmStuckPayment('apt-1', { ...receptionist, userId: 'rec-02' }),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(ConflictException);
    });
  });

  // ---------------------------------------------------------------- changeSlotAndConfirm
  describe('changeSlotAndConfirm', () => {
    it('changes slot & doctor on an unpaid_expired cancelled appointment (within 30 minutes), bypasses 1-hour close rule, confirms and emits mail event', async () => {
      const expiredCancelledAppt = {
        appointmentId: 'apt-3',
        patientId: 'pat-3',
        doctorId: 'doc-old',
        slotId: 'slot-old',
        bookingChannel: 'online',
        status: 'cancelled',
        seatCounted: false,
        cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
        slot: { slotId: 'slot-old', slotEndTime: PAST_SLOT_END },
        invoices: [{ invoiceId: 'inv-3', totalAmount: 200000, payments: [] }],
      };
      // New slot starts in 20 minutes (less than 1 hour -> allowed for receptionist!)
      const newSlotStart = new Date(NOW.getTime() + 20 * 60_000);
      const newSlotEnd = new Date(NOW.getTime() + 140 * 60_000);
      const newSlot = {
        slotId: 'slot-new',
        status: 'free',
        bookedCount: 2,
        capacity: 10,
        slotStartTime: newSlotStart,
        slotEndTime: newSlotEnd,
        schedule: { status: 'active', doctorId: 'doc-new' },
      };

      prisma.appointment.findUnique.mockResolvedValue(expiredCancelledAppt);
      prisma.appointmentSlot.findUnique.mockResolvedValue(newSlot);
      jest.spyOn(slotSeatUtil, 'reserveSlotSeat').mockResolvedValue({
        slotId: 'slot-new',
        bookedCount: 3,
        capacity: 10,
        status: 'free',
      });
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({
        ...expiredCancelledAppt,
        status: 'confirmed',
        seatCounted: true,
        slotId: 'slot-new',
        doctorId: 'doc-new',
      });

      const res = await service.changeSlotAndConfirm('apt-3', { newSlotId: 'slot-new' }, receptionist);

      expect(res.status).toBe('confirmed');
      expect(res.slotId).toBe('slot-new');
      expect(res.doctorId).toBe('doc-new');
      expect(slotSeatUtil.reserveSlotSeat).toHaveBeenCalledWith(prisma, 'slot-new');
      expect(invoiceService.markPaidIfSettled).toHaveBeenCalledWith('inv-3');
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        PREPAID_APPOINTMENT_CONFIRMED_EVENT,
        expect.objectContaining({ appointmentId: 'apt-3', invoiceId: 'inv-3' }),
      );
      expect(auditLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: expect.objectContaining({
            action: 'stuck_payment_change_slot',
            oldSlotId: 'slot-old',
            newSlotId: 'slot-new',
            newDoctorId: 'doc-new',
          }),
        }),
      );
    });
  });

  // ---------------------------------------------------------------- rejectStuckPayment
  describe('rejectStuckPayment', () => {
    it('cancels appointment with payment_proof_rejected reason and records audit log', async () => {
      prisma.appointment.findUnique.mockResolvedValue({
        appointmentId: 'apt-4',
        patientId: 'pat-4',
        bookingChannel: 'online',
        status: 'pending',
        seatCounted: false,
        cancelReason: null,
        slot: { slotEndTime: FUTURE_SLOT_END },
      });
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({
        appointmentId: 'apt-4',
        status: 'cancelled',
        cancelReason: 'payment_proof_rejected: Không thấy giao dịch trên sao kê',
      });

      const res = await service.rejectStuckPayment(
        'apt-4',
        { reason: 'Không thấy giao dịch trên sao kê' },
        receptionist,
      );

      expect(res.status).toBe('cancelled');
      expect(res.cancelReason).toContain('payment_proof_rejected:');
      expect(prisma.invoice.updateMany).toHaveBeenCalledWith({
        where: {
          appointmentId: 'apt-4',
          status: 'pending',
          payments: { none: { status: 'success' } },
        },
        data: { status: 'cancelled' },
      });
      expect(paymentService.cancelPendingLinksForAppointment).toHaveBeenCalledWith('apt-4');
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        STUCK_PAYMENT_REJECTED_EVENT,
        expect.objectContaining({
          appointmentId: 'apt-4',
          reason: 'Không thấy giao dịch trên sao kê',
        }),
      );
      expect(auditLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: expect.objectContaining({ action: 'stuck_payment_reject' }),
        }),
      );
    });

    it('rejects empty reason', async () => {
      await expect(service.rejectStuckPayment('apt-4', { reason: '   ' }, receptionist)).rejects.toThrow(
        BadRequestException,
      );
    });
  });
});
