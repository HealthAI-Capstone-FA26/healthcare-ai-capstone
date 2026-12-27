import { Prisma } from '@prisma/client';
import { MarkNoShowCron } from '../../../../src/common/cron/mark-no-show.cron';
import { CancelUnpaidOnlineCron } from '../../../../src/common/cron/cancel-unpaid-online.cron';
import { CleanupDraftPatientsCron } from '../../../../src/common/cron/cleanup-draft-patients.cron';
import { AppointmentReminderCron } from '../../../../src/common/cron/appointment-reminder.cron';
import { DRAFT_PATIENT_RETENTION_DAYS } from '../../../../src/common/constants/patient-status.constants';
import { UNPAID_EXPIRED_CANCEL_REASON } from '../../../../src/modules/patient-flow/appointment-registration/appointment/stuck-payment.service';
import { AppointmentService } from '../../../../src/modules/patient-flow/appointment-registration/appointment/appointment.service';
import * as hospitalClock from '../../../../src/common/utils/hospital-clock.util';

const p2003 = () =>
  new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', {
    code: 'P2003',
    clientVersion: 'test',
  } as any);

describe('Phase 6 — Crons & Null-patient resilience', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ---------------------------------------------------------------- MarkNoShowCron
  describe('MarkNoShowCron', () => {
    it('does NOT include 11:30:00 slot at 11:30:59, includes it at 11:31:00, covers follow_up pending, excludes walk_in, and is idempotent on repeat run', async () => {
      const slotEnd = new Date('2026-12-16T11:30:00.000Z');
      const dbAppointments = [
        { appointmentId: 'onl-1', bookingChannel: 'online', appointmentType: 'initial', status: 'confirmed', slotEndTime: slotEnd },
        { appointmentId: 'fu-1', bookingChannel: 'doctor_follow_up', appointmentType: 'follow_up', status: 'pending', slotEndTime: slotEnd },
        { appointmentId: 'walk-1', bookingChannel: 'walk_in', appointmentType: 'initial', status: 'confirmed', slotEndTime: slotEnd },
      ];

      const prisma: any = {
        appointment: {
          updateMany: jest.fn(async ({ where, data }: any) => {
            const cutoff = where.slot?.slotEndTime?.lte ?? where.OR?.[0]?.slot?.slotEndTime?.lte;
            let count = 0;
            for (const a of dbAppointments) {
              const channelMatch = where.bookingChannel ? a.bookingChannel === where.bookingChannel : true;
              const typeMatch = where.appointmentType ? a.appointmentType === where.appointmentType : true;
              if (channelMatch && typeMatch && a.status === where.status && a.slotEndTime <= cutoff) {
                a.status = data.status;
                count += 1;
              }
            }
            return { count };
          }),
        },
      };
      const redisService: any = {
        acquireLock: jest.fn().mockResolvedValue('lock-token'),
        releaseLock: jest.fn().mockResolvedValue(undefined),
      };

      const cron = new MarkNoShowCron(prisma, redisService);

      // 11:30:59 -> chưa qua phút cuối -> 0 ca chuyển no_show
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-16T11:30:59.000Z'));
      const atLastSecond = await cron.run();
      expect(atLastSecond).toEqual({ onlineNoShowCount: 0, followUpNoShowCount: 0, totalNoShowCount: 0 });
      expect(dbAppointments.map((a) => a.status)).toEqual(['confirmed', 'pending', 'confirmed']);

      // 11:31:00 -> quá phút cuối -> online confirmed + follow_up pending thành no_show; walk_in giữ nguyên
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-16T11:31:00.000Z'));
      const firstRun = await cron.run();
      expect(firstRun).toEqual({ onlineNoShowCount: 1, followUpNoShowCount: 1, totalNoShowCount: 2 });
      expect(dbAppointments.map((a) => a.status)).toEqual(['no_show', 'no_show', 'confirmed']);

      // Chạy lần 2 -> không đổi kết quả (idempotent)
      const secondRun = await cron.run();
      expect(secondRun).toEqual({ onlineNoShowCount: 0, followUpNoShowCount: 0, totalNoShowCount: 0 });
      expect(dbAppointments.map((a) => a.status)).toEqual(['no_show', 'no_show', 'confirmed']);
    });

    it('skips execution when Redis lock is held by another instance', async () => {
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-16T12:00:00.000Z'));
      const prisma: any = { appointment: { updateMany: jest.fn() } };
      const redisService: any = {
        acquireLock: jest.fn().mockResolvedValue(null),
        releaseLock: jest.fn(),
      };
      const cron = new MarkNoShowCron(prisma, redisService);

      await cron.handleCron();

      expect(prisma.appointment.updateMany).not.toHaveBeenCalled();
      expect(redisService.releaseLock).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------- CancelUnpaidOnlineCron
  describe('CancelUnpaidOnlineCron', () => {
    it('cancels only unpaid online pending appointments past slotEndTime without proof or success payment, and cancels PayOS links best-effort', async () => {
      const now = new Date('2026-12-16T12:00:00.000Z');
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(now);

      const prisma: any = {
        appointment: {
          findMany: jest.fn().mockResolvedValue([
            { appointmentId: 'apt-unpaid', appointmentCode: 'LH001' },
          ]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        payment: { updateMany: jest.fn() },
      };
      const redisService: any = {
        acquireLock: jest.fn().mockResolvedValue('tok'),
        releaseLock: jest.fn().mockResolvedValue(undefined),
      };
      const paymentService: any = {
        cancelPendingLinksForAppointment: jest.fn().mockResolvedValue(undefined),
      };

      const cron = new CancelUnpaidOnlineCron(prisma, redisService, paymentService);
      const res = await cron.run();

      expect(res).toEqual({ cancelledCount: 1 });
      // Kiểm tra query lọc đúng: chưa có ảnh chứng từ (paymentProofUrl: null), chưa trả tiền (invoices.none...), đã hết slot hoặc quá 30 phút
      expect(prisma.appointment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            bookingChannel: 'online',
            status: 'pending',
            seatCounted: false,
            paymentProofUrl: null,
            OR: [
              { slot: { slotEndTime: { lte: now } } },
              { createdAt: { lte: expect.any(Date) } },
            ],
            invoices: { none: { payments: { some: { status: 'success' } } } },
          },
        }),
      );
      expect(paymentService.cancelPendingLinksForAppointment).toHaveBeenCalledWith('apt-unpaid');
      expect(prisma.appointment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            appointmentId: 'apt-unpaid',
            paymentProofUrl: null,
            invoices: { none: { payments: { some: { status: 'success' } } } },
          }),
          data: expect.objectContaining({
            status: 'cancelled',
            cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
          }),
        }),
      );
    });

    it('blocks concurrent execution when Redis lock cannot be acquired', async () => {
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-16T12:00:00.000Z'));
      const prisma: any = { appointment: { findMany: jest.fn() } };
      const redisService: any = { acquireLock: jest.fn().mockResolvedValue(null), releaseLock: jest.fn() };
      const cron = new CancelUnpaidOnlineCron(prisma, redisService);

      await cron.handleCron();

      expect(prisma.appointment.findMany).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------- CleanupDraftPatientsCron
  describe('CleanupDraftPatientsCron', () => {
    it('uses 7-day retention based on appointmentDate, records AuditLog, deletes unpaid payments/invoices + patient, and keeps Appointment with patientId = null', async () => {
      expect(DRAFT_PATIENT_RETENTION_DAYS).toBe(7);
      const wallNow = new Date('2026-12-16T01:00:00.000Z');
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(wallNow);

      const prisma: any = {
        $transaction: jest.fn(async (cb: any) => cb(prisma)),
        appointment: {
          updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        },
        patient: {
          findMany: jest.fn().mockResolvedValue([
            {
              patientId: 'pat-draft-1',
              patientCode: 'BN9001',
              appointments: [{ appointmentId: 'apt-1', appointmentCode: 'LH001' }],
              suggestedAppointments: [{ appointmentId: 'apt-2', appointmentCode: 'LH002' }],
            },
          ]),
          delete: jest.fn().mockResolvedValue({}),
        },
        invoice: {
          findMany: jest.fn().mockResolvedValue([{ invoiceId: 'inv-1' }]),
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        payment: {
          count: jest.fn().mockResolvedValue(0),
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        invoiceItem: {
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        notification: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const redisService: any = {
        acquireLock: jest.fn().mockResolvedValue('tok'),
        releaseLock: jest.fn().mockResolvedValue(undefined),
      };
      const auditLog: any = {
        record: jest.fn().mockResolvedValue(undefined),
      };

      const cron = new CleanupDraftPatientsCron(prisma, redisService, auditLog);
      const res = await cron.run();

      expect(res).toEqual({ noShowCount: 2, deletedCount: 1, skippedCount: 0 });
      // Bước A chỉ đánh no_show lịch walk_in
      expect(prisma.appointment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ bookingChannel: 'walk_in' }),
          data: { status: 'no_show' },
        }),
      );
      // Query patient draft lọc theo appointmentDate >= 2026-12-09 (7 ngày) và Payment success, KHÔNG dùng createdAt khi đã có appointment
      expect(prisma.patient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'draft',
            invoices: { none: { payments: { some: { status: 'success' } } } },
          }),
        }),
      );
      // Ghi audit trong cùng transaction với patientCode & appointmentCodes
      expect(auditLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: 'cron',
          action: 'delete',
          resourceType: 'patients',
          resourceId: 'pat-draft-1',
          changes: expect.objectContaining({
            patientCode: 'BN9001',
            appointmentCodes: ['LH001', 'LH002'],
          }),
        }),
        prisma,
      );
      // Giữ Appointment, đặt patientId = null và suggestedPatientId = null
      expect(prisma.appointment.updateMany).toHaveBeenCalledWith({
        where: { appointmentId: { in: ['apt-1'] }, patientId: 'pat-draft-1' },
        data: { patientId: null },
      });
      expect(prisma.appointment.updateMany).toHaveBeenCalledWith({
        where: { appointmentId: { in: ['apt-2'] }, suggestedPatientId: 'pat-draft-1' },
        data: { suggestedPatientId: null },
      });
      // Xoá payment chưa trả + invoice_items + invoices -> xoá patient
      expect(prisma.payment.deleteMany).toHaveBeenCalledWith({
        where: { invoiceId: { in: ['inv-1'] }, status: { not: 'success' } },
      });
      expect(prisma.invoiceItem.deleteMany).toHaveBeenCalledWith({ where: { invoiceId: { in: ['inv-1'] } } });
      expect(prisma.invoice.deleteMany).toHaveBeenCalledWith({ where: { invoiceId: { in: ['inv-1'] } } });
      expect(prisma.patient.delete).toHaveBeenCalledWith({ where: { patientId: 'pat-draft-1' } });
    });

    it('skips draft patient if paid Payment is found inside transaction or P2003 FK error occurs', async () => {
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-16T01:00:00.000Z'));

      const prisma: any = {
        $transaction: jest.fn(async (cb: any) => cb(prisma)),
        appointment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        patient: {
          findMany: jest.fn().mockResolvedValue([
            {
              patientId: 'pat-paid',
              patientCode: 'BN1',
              appointments: [{ appointmentId: 'a-1', appointmentCode: 'LH1' }],
              suggestedAppointments: [],
            },
            {
              patientId: 'pat-fk',
              patientCode: 'BN2',
              appointments: [{ appointmentId: 'a-2', appointmentCode: 'LH2' }],
              suggestedAppointments: [],
            },
          ]),
          delete: jest.fn().mockRejectedValue(p2003()),
        },
        invoice: { findMany: jest.fn().mockResolvedValue([{ invoiceId: 'inv-1' }]), deleteMany: jest.fn() },
        payment: { count: jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0), deleteMany: jest.fn() },
        invoiceItem: { deleteMany: jest.fn() },
        notification: { updateMany: jest.fn() },
      };
      const cron = new CleanupDraftPatientsCron(
        prisma,
        { acquireLock: jest.fn().mockResolvedValue('tok'), releaseLock: jest.fn() } as any,
        { record: jest.fn() } as any,
      );

      const res = await cron.run();

      expect(res).toEqual({ noShowCount: 0, deletedCount: 0, skippedCount: 2 });
      expect(prisma.patient.delete).toHaveBeenCalledTimes(1); // pat-paid bị bỏ qua trước khi chạm tới delete
    });

    it('blocks concurrent cleanup run when Redis lock is held', async () => {
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-16T01:00:00.000Z'));
      const prisma: any = { appointment: { updateMany: jest.fn() } };
      const cron = new CleanupDraftPatientsCron(
        prisma,
        { acquireLock: jest.fn().mockResolvedValue(null), releaseLock: jest.fn() } as any,
      );

      await cron.handleCron();

      expect(prisma.appointment.updateMany).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------- AppointmentReminderCron
  describe('AppointmentReminderCron', () => {
    it('reminds only confirmed online and pending|confirmed follow_up appointments, and safely skips patient=null', async () => {
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-16T08:00:00.000Z'));
      const prisma: any = {
        appointment: {
          findMany: jest.fn().mockResolvedValue([
            {
              appointmentId: 'a-null',
              appointmentCode: 'LH000',
              appointmentType: 'initial',
              appointmentDate: new Date('2026-12-17T00:00:00.000Z'),
              appointmentTime: null,
              patient: null,
              doctor: null,
            },
            {
              appointmentId: 'a-ok',
              appointmentCode: 'LH001',
              appointmentType: 'initial',
              appointmentDate: new Date('2026-12-17T00:00:00.000Z'),
              appointmentTime: new Date('1970-01-01T09:30:00.000Z'),
              patient: { patientId: 'pat-1', userId: 'u-1' },
              doctor: { fullName: 'Nguyễn Văn B' },
            },
          ]),
        },
        notification: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      const config: any = { get: jest.fn(() => undefined) };
      const notificationService: any = { enqueue: jest.fn().mockResolvedValue(2) };

      const cron = new AppointmentReminderCron(prisma, config, notificationService);
      const count = await cron.sendReminders();

      expect(count).toBe(1);
      expect(prisma.appointment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            patientId: { not: null },
            OR: [
              { bookingChannel: 'online', status: 'confirmed' },
              { bookingChannel: 'doctor_follow_up', status: { in: ['pending', 'confirmed'] } },
            ],
          }),
        }),
      );
      expect(notificationService.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------- AppointmentService null-patient resilience
  describe('AppointmentService null-patient resilience', () => {
    it('handles appointment.patient = null gracefully in findById, getVisitSummary and findMany', async () => {
      const apptWithNullPatient = {
        appointmentId: 'apt-cleaned',
        appointmentCode: 'LH404',
        patientId: null,
        bookedByUserId: null,
        status: 'cancelled',
        cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
        patient: null,
        doctor: { doctorId: 'doc-1' },
        slot: null,
        queueTicket: null,
        encounter: null,
      };
      const prisma: any = {
        appointment: {
          findUnique: jest.fn().mockResolvedValue(apptWithNullPatient),
          findMany: jest.fn().mockResolvedValue([apptWithNullPatient]),
        },
      };
      const service = new AppointmentService(
        prisma,
        {} as any,
        {} as any,
        { get: () => 'secret' } as any,
      );
      const staff: any = { userId: 'rec-1', permissions: ['appointment:read:all'] };

      await expect(service.findById('apt-cleaned', staff)).resolves.toMatchObject({ patient: null });
      await expect(service.getVisitSummary('apt-cleaned', staff)).resolves.toMatchObject({ patient: null });
      await expect(service.findMany({ search: 'LH404' }, staff)).resolves.toHaveLength(1);
    });
  });
});
