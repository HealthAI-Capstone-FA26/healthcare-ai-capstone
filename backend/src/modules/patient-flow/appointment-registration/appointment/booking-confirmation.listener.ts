import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RedisService } from '../../../../redis/redis.service';
import { MailService } from '../../../platform/mail/mail.service';
import { InvoiceService } from '../../../payment/invoice/invoice.service';
import {
  PREPAID_APPOINTMENT_CONFIRMED_EVENT,
  PrepaidAppointmentConfirmedEvent,
} from '../../../payment/payment/events/prepaid-appointment-confirmed.event';
import {
  STUCK_PAYMENT_REJECTED_EVENT,
  StuckPaymentRejectedEvent,
} from './stuck-payment.service';
import { bookingEmailKey } from './booking-access.util';

/** Sau khi lịch online được trả trước và 'confirmed': gửi mail bill (PDF) + giấy hẹn. Lỗi chỉ ghi log. */
@Injectable()
export class BookingConfirmationListener {
  private readonly logger = new Logger(BookingConfirmationListener.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly mailService: MailService,
    private readonly invoiceService: InvoiceService,
  ) {}

  @OnEvent(PREPAID_APPOINTMENT_CONFIRMED_EVENT)
  async handle(event: PrepaidAppointmentConfirmedEvent): Promise<void> {
    try {
      const appointment = await this.prisma.appointment.findUnique({
        where: { appointmentId: event.appointmentId },
        include: { patient: true, doctor: true, slot: true },
      });
      if (!appointment?.slot || !appointment.patient) return;

      const to = await this.resolveRecipientEmail(
        event.appointmentId,
        appointment.patient.email,
        appointment.bookedByUserId,
      );
      if (!to) return;

      const invoice = await this.invoiceService.findById(event.invoiceId);
      await this.mailService.sendOnlineBookingSuccessMail({
        to,
        appointmentCode: appointment.appointmentCode,
        patientName: appointment.patient.fullName,
        patientSubLabel: appointment.patient.patientCode,
        doctorName:
          [appointment.doctor?.title, appointment.doctor?.fullName].filter(Boolean).join(' ') ||
          'Bác sĩ chuyên khoa Tim mạch',
        slotStartTime: appointment.slot.slotStartTime,
        slotEndTime: appointment.slot.slotEndTime,
        reasonForVisit: appointment.reasonForVisit,
        isGuest: !appointment.bookedByUserId,
        invoiceCode: invoice.invoiceCode,
        paidAmount: Number(invoice.totalAmount),
        attachment: await this.loadInvoicePdf(event.invoiceId, invoice.invoiceCode),
      });
    } catch (err) {
      this.logger.warn(
        `Không gửi được mail giấy hẹn cho lịch ${event.appointmentId}: ${(err as Error).message}`,
      );
    }
  }

  @OnEvent(STUCK_PAYMENT_REJECTED_EVENT)
  async handleRejected(event: StuckPaymentRejectedEvent): Promise<void> {
    try {
      const appointment = await this.prisma.appointment.findUnique({
        where: { appointmentId: event.appointmentId },
        include: { patient: true, doctor: true, slot: true },
      });
      if (!appointment) return;

      const to = await this.resolveRecipientEmail(
        event.appointmentId,
        appointment.patient?.email,
        appointment.bookedByUserId,
      );
      if (!to) return;

      await this.mailService.sendStuckPaymentRejectedMail({
        to,
        appointmentCode: appointment.appointmentCode,
        patientName: appointment.patient?.fullName || 'Quý khách',
        doctorName:
          [appointment.doctor?.title, appointment.doctor?.fullName].filter(Boolean).join(' ') ||
          'Bác sĩ chuyên khoa Tim mạch',
        slotStartTime: appointment.slot?.slotStartTime ?? appointment.appointmentDate,
        slotEndTime: appointment.slot?.slotEndTime ?? null,
        reason: event.reason,
      });
    } catch (err) {
      this.logger.warn(
        `Không gửi được mail từ chối chứng từ cho lịch ${event.appointmentId}: ${(err as Error).message}`,
      );
    }
  }

  private async resolveRecipientEmail(
    appointmentId: string,
    patientEmail?: string | null,
    bookedByUserId?: string | null,
  ): Promise<string | null> {
    const bookingEmail = await this.redis
      .getClient()
      .get(bookingEmailKey(appointmentId))
      .catch(() => null);
    let to = bookingEmail?.trim() || patientEmail?.trim() || null;
    if (!to && bookedByUserId) {
      const booker = await this.prisma.user.findUnique({
        where: { userId: bookedByUserId },
        select: { email: true },
      });
      to = booker?.email?.trim() || null;
    }
    return to;
  }

  // Không lấy được PDF thì vẫn gửi giấy hẹn (không đính kèm).
  private async loadInvoicePdf(invoiceId: string, invoiceCode: string) {
    try {
      const { url } = await this.invoiceService.getOrGeneratePdfUrl(invoiceId);
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const content = Buffer.from(await response.arrayBuffer()).toString('base64');
      return { name: `${invoiceCode}.pdf`, content };
    } catch (err) {
      this.logger.warn(`Không đính kèm được PDF hoá đơn ${invoiceCode}: ${(err as Error).message}`);
      return undefined;
    }
  }
}
