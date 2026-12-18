import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../../../../prisma/prisma.service';
import {
  buildS3PublicUrl,
  UPLOAD_CONSTANTS,
  uploadImageToS3,
} from '../../../../common/configs/upload.config';
import { AppointmentStatus } from '../../../../common/utils/appointment-status.util';
import { verifyGuestToken } from '../../../../common/utils/guest-token.util';
import { getHospitalWallClockNow } from '../../../../common/utils/hospital-clock.util';
import { reserveSlotSeat } from '../../../../common/utils/slot-seat.util';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { InvoiceService } from '../../../payment/invoice/invoice.service';
import { PaymentService } from '../../../payment/payment/payment.service';
import {
  PREPAID_APPOINTMENT_CONFIRMED_EVENT,
  PrepaidAppointmentConfirmedEvent,
} from '../../../payment/payment/events/prepaid-appointment-confirmed.event';
import { AuditLogService } from '../../../platform/audit-log/audit-log.service';
import { AUDIT_ACTION, AUDIT_OUTCOME } from '../../../platform/audit-log/audit-log.constants';
import { requireGuestTokenSecret } from './booking-access.util';
import { UploadPaymentProofDto } from './dto/upload-payment-proof.dto';
import { ChangeStuckPaymentSlotDto } from './dto/change-stuck-payment-slot.dto';
import { RejectStuckPaymentDto } from './dto/reject-stuck-payment.dto';

export const UNPAID_EXPIRED_CANCEL_REASON = 'unpaid_expired';
export const PAYMENT_PROOF_REJECTED_PREFIX = 'payment_proof_rejected';
export const PROOF_RETENTION_MS = 30 * 60 * 1000;
export const STUCK_PAYMENT_REJECTED_EVENT = 'appointment.stuck_payment_rejected';

export class StuckPaymentRejectedEvent {
  constructor(
    public readonly appointmentId: string,
    public readonly reason: string,
  ) {}
}

@Injectable()
export class StuckPaymentService {
  private readonly logger = new Logger(StuckPaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly invoiceService: InvoiceService,
    private readonly paymentService: PaymentService,
    private readonly eventEmitter: EventEmitter2,
    @Optional() private readonly auditLog?: AuditLogService,
  ) {}

  // Còn tới hết phút cuối của slot (giống luật check-in và confirmPrepaidAppointment).
  private isSlotStillOpenForConfirm(
    slot: { slotEndTime: Date; schedule: { status: string } } | null | undefined,
    now: Date,
  ): boolean {
    return (
      !!slot &&
      slot.schedule.status !== 'cancelled' &&
      now.getTime() < slot.slotEndTime.getTime() + 60_000
    );
  }

  // Lịch hợp lệ để upload chứng từ / xử lý kẹt: online, chưa giữ chỗ, đang 'pending' HOẶC
  // bị cron huỷ vì chưa trả ('unpaid_expired') trong vòng 30 phút sau giờ kết thúc slot.
  private isWithinUnpaidCancelledWindow(
    appointment: { status: string; cancelReason: string | null; slot?: { slotEndTime: Date } | null },
    now: Date,
  ): boolean {
    if (appointment.status !== AppointmentStatus.CANCELLED) return false;
    if (appointment.cancelReason !== UNPAID_EXPIRED_CANCEL_REASON) return false;
    if (!appointment.slot) return false;
    return now.getTime() <= appointment.slot.slotEndTime.getTime() + PROOF_RETENTION_MS;
  }

  private assertEligibleForStuckResolution(
    appointment: {
      bookingChannel: string;
      seatCounted: boolean;
      status: string;
      cancelReason: string | null;
      slot?: { slotEndTime: Date } | null;
    },
    now: Date,
  ): void {
    if (appointment.bookingChannel !== 'online') {
      throw new BadRequestException('Chỉ áp dụng xử lý thanh toán kẹt cho lịch đặt online');
    }
    if (appointment.seatCounted) {
      throw new BadRequestException('Lịch hẹn này đã được xác nhận và giữ chỗ trước đó');
    }
    const isPending = appointment.status === AppointmentStatus.PENDING;
    const isUnpaidCancelled = this.isWithinUnpaidCancelledWindow(appointment, now);
    if (!isPending && !isUnpaidCancelled) {
      throw new BadRequestException(
        `Lịch hẹn ở trạng thái '${appointment.status}' không thuộc diện chờ xử lý thanh toán kẹt`,
      );
    }
  }

  /**
   * POST /appointments/guest/payment-proof — endpoint công khai bảo vệ bằng accessToken của phase 3.
   * Bệnh nhân upload ảnh chứng từ chuyển khoản (JPEG/PNG/WebP) + lý do; cho upload lại tới khi lễ tân xử lý xong,
   * kể cả lịch bị cron huỷ vì chưa trả trong vòng 30 phút sau giờ kết thúc slot.
   */
  async uploadPaymentProof(dto: UploadPaymentProofDto, file?: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('Vui lòng đính kèm ảnh chứng từ chuyển khoản (JPEG, PNG hoặc WebP)');
    }
    if (!UPLOAD_CONSTANTS.PAYMENT_PROOF_MIME_TYPES.includes(file.mimetype)) {
      throw new BadRequestException(
        `Định dạng ảnh chứng từ không hỗ trợ. Chỉ nhận: ${UPLOAD_CONSTANTS.PAYMENT_PROOF_MIME_TYPES.join(', ')}`,
      );
    }

    const now = getHospitalWallClockNow();
    const appointmentId = verifyGuestToken(
      dto.token,
      now,
      requireGuestTokenSecret(this.configService),
    );
    if (!appointmentId) {
      throw new BadRequestException('Liên kết không hợp lệ hoặc đã hết hạn');
    }

    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: { slot: true },
    });
    if (!appointment) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }
    this.assertEligibleForStuckResolution(appointment, now);

    const { objectName } = await uploadImageToS3(file, 'payment-proofs');
    const paymentProofUrl = buildS3PublicUrl(objectName);

    const updated = await this.prisma.appointment.update({
      where: { appointmentId },
      data: {
        paymentProofUrl,
        paymentProofReason: dto.reason?.trim() || null,
        paymentProofUploadedAt: now,
      },
      select: {
        appointmentId: true,
        appointmentCode: true,
        status: true,
        paymentProofUrl: true,
        paymentProofReason: true,
        paymentProofUploadedAt: true,
      },
    });

    return updated;
  }

  /**
   * GET /appointments/stuck-payments — danh sách chờ duyệt cho lễ tân:
   * - Lịch online 'pending', chưa tính chỗ, đã có ảnh chứng từ HOẶC đã có Payment 'success';
   * - Lịch online bị cron huỷ vì chưa trả ('unpaid_expired'), có ảnh chứng từ trong vòng 7 ngày sau slot.
   */
  async listStuckPayments() {
    const now = getHospitalWallClockNow();
    const sevenDaysAgo = new Date(now.getTime() - PROOF_RETENTION_MS);

    return this.prisma.appointment.findMany({
      where: {
        bookingChannel: 'online',
        seatCounted: false,
        OR: [
          {
            status: AppointmentStatus.PENDING,
            OR: [
              { paymentProofUrl: { not: null } },
              { invoices: { some: { payments: { some: { status: 'success' } } } } },
            ],
          },
          {
            status: AppointmentStatus.CANCELLED,
            cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
            paymentProofUrl: { not: null },
            slot: { slotEndTime: { gte: sevenDaysAgo } },
          },
        ],
      },
      include: {
        patient: {
          select: {
            patientId: true,
            patientCode: true,
            fullName: true,
            phoneNumber: true,
            email: true,
            identityNumber: true,
          },
        },
        doctor: {
          select: { doctorId: true, doctorCode: true, fullName: true, title: true },
        },
        slot: {
          include: { schedule: { select: { scheduleId: true, status: true, workDate: true } } },
        },
        invoices: {
          include: { payments: true },
          orderBy: { createdAt: 'desc' },
        },
      },
      orderBy: [{ paymentProofUploadedAt: 'desc' }, { createdAt: 'desc' }],
    });
  }

  /**
   * POST /appointments/:id/stuck-payment/confirm — lễ tân đối chiếu sao kê rồi xác nhận giữ nguyên slot cũ.
   * Bước 1: kiểm tra giờ TRƯỚC — slot đã qua phút cuối (hoặc lịch bác sĩ đã huỷ) -> KHÔNG tăng bookedCount,
   *         trả lỗi mã SLOT_EXPIRED để frontend chuyển lễ tân sang Đổi slot.
   * Bước 2 (transaction): CAS trên seatCounted=false -> kiểm tra lại giờ -> reserveSlotSeat -> ghi Payment success
   *         (không tạo trùng) -> confirmed + seatCounted=true.
   * Bước 3 (sau commit): markPaidIfSettled, phát event gửi mail bill + giấy hẹn, huỷ link QR còn lại nếu slot đầy, ghi AuditLog.
   */
  async confirmStuckPayment(appointmentId: string, currentUser: RequestUser) {
    const nowBefore = getHospitalWallClockNow();
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: {
        slot: { include: { schedule: true } },
        invoices: { include: { payments: true }, orderBy: { createdAt: 'desc' } },
      },
    });
    if (!appointment) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }
    this.assertEligibleForStuckResolution(appointment, nowBefore);

    // Bước 1: kiểm tra giờ TRƯỚC khi đụng bookedCount
    if (!appointment.slotId || !this.isSlotStillOpenForConfirm(appointment.slot, nowBefore)) {
      throw new BadRequestException({
        code: 'SLOT_EXPIRED',
        message: 'Khung giờ khám của lịch hẹn đã kết thúc hoặc bị huỷ, vui lòng dùng chức năng Đổi slot trước khi xác nhận',
      });
    }

    const invoice = appointment.invoices[0];
    if (!invoice) {
      throw new BadRequestException('Lịch hẹn chưa có hoá đơn phí khám để xác nhận thanh toán');
    }

    const txResult = await this.prisma.$transaction(async (tx) => {
      // CAS: 2 lễ tân bấm đồng thời chỉ 1 request claim được appointment
      const claimWhere =
        appointment.status === AppointmentStatus.CANCELLED
          ? {
              appointmentId,
              bookingChannel: 'online',
              seatCounted: false,
              status: AppointmentStatus.CANCELLED,
              cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
            }
          : {
              appointmentId,
              bookingChannel: 'online',
              seatCounted: false,
              status: AppointmentStatus.PENDING,
            };

      const claimed = await tx.appointment.updateMany({
        where: claimWhere,
        data: {
          status: AppointmentStatus.CONFIRMED,
          seatCounted: true,
          cancelledAt: null,
          cancelReason: null,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Lịch hẹn đã được xử lý bởi thao tác khác');
      }

      // Kiểm tra lại giờ ngay trong transaction trước khi giữ chỗ
      const freshSlot = await tx.appointmentSlot.findUnique({
        where: { slotId: appointment.slotId! },
        include: { schedule: true },
      });
      if (!this.isSlotStillOpenForConfirm(freshSlot, getHospitalWallClockNow())) {
        throw new BadRequestException({
          code: 'SLOT_EXPIRED',
          message: 'Khung giờ khám của lịch hẹn vừa kết thúc hoặc bị huỷ, vui lòng dùng chức năng Đổi slot',
        });
      }

      const reserved = await reserveSlotSeat(tx, appointment.slotId!);
      if (!reserved) {
        throw new ConflictException({
          code: 'SLOT_FULL',
          message: 'Khung giờ này đã hết chỗ, vui lòng dùng chức năng Đổi slot',
        });
      }

      // Ghi nhận Payment success nếu hoá đơn chưa có Payment success nào
      const existingSuccess = await tx.payment.findFirst({
        where: { invoiceId: invoice.invoiceId, status: 'success' },
        select: { paymentId: true },
      });
      let paymentCreated = false;
      if (!existingSuccess) {
        await tx.payment.create({
          data: {
            invoiceId: invoice.invoiceId,
            paymentMethod: 'bank_transfer',
            amount: invoice.totalAmount,
            status: 'success',
            paidAt: new Date(),
            receivedByUserId: currentUser.userId,
          },
        });
        paymentCreated = true;
      }

      const confirmedAppointment = await tx.appointment.findUniqueOrThrow({
        where: { appointmentId },
        include: { patient: true, doctor: true, slot: true },
      });

      return {
        appointment: confirmedAppointment,
        slotId: reserved.slotId,
        slotFull: reserved.status === 'full',
        invoiceId: invoice.invoiceId,
        paymentCreated,
      };
    });

    await this.afterStuckConfirmed(txResult.appointment.appointmentId, txResult.invoiceId, txResult.slotId, txResult.slotFull);

    await this.auditLog?.record({
      actorType: 'user',
      actorUserId: currentUser.userId,
      action: AUDIT_ACTION.UPDATE,
      resourceType: 'appointments',
      resourceId: appointmentId,
      patientId: appointment.patientId,
      outcome: AUDIT_OUTCOME.SUCCESS,
      changes: {
        action: 'stuck_payment_confirm',
        slotId: txResult.slotId,
        invoiceId: txResult.invoiceId,
        paymentCreated: txResult.paymentCreated,
      },
    });

    return txResult.appointment;
  }

  /**
   * POST /appointments/:id/stuck-payment/change-slot — lễ tân đổi sang slot mới còn chỗ và xác nhận luôn.
   * Cho phép chạy cả trên lịch bị cron huỷ vì chưa trả ('unpaid_expired' trong 7 ngày), không áp luật 1 tiếng.
   * Sau commit gửi mail bill + giấy hẹn với khung giờ & bác sĩ mới và ghi AuditLog.
   */
  async changeSlotAndConfirm(
    appointmentId: string,
    dto: ChangeStuckPaymentSlotDto,
    currentUser: RequestUser,
  ) {
    const now = getHospitalWallClockNow();
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: {
        slot: true,
        invoices: { include: { payments: true }, orderBy: { createdAt: 'desc' } },
      },
    });
    if (!appointment) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }
    this.assertEligibleForStuckResolution(appointment, now);

    const newSlot = await this.prisma.appointmentSlot.findUnique({
      where: { slotId: dto.newSlotId },
      include: { schedule: true },
    });
    if (!newSlot || newSlot.status !== 'free' || newSlot.bookedCount >= newSlot.capacity) {
      throw new ConflictException({
        code: 'SLOT_FULL',
        message: 'Slot mới không tồn tại hoặc đã hết chỗ, vui lòng chọn slot khác',
      });
    }
    if (!this.isSlotStillOpenForConfirm(newSlot, now)) {
      throw new BadRequestException({
        code: 'SLOT_EXPIRED',
        message: 'Slot mới đã kết thúc hoặc lịch bác sĩ đã bị huỷ, vui lòng chọn slot khác',
      });
    }

    const invoice = appointment.invoices[0];
    if (!invoice) {
      throw new BadRequestException('Lịch hẹn chưa có hoá đơn phí khám để xác nhận thanh toán');
    }

    const oldSlotId = appointment.slotId;
    const oldDoctorId = appointment.doctorId;

    const txResult = await this.prisma.$transaction(async (tx) => {
      const claimWhere =
        appointment.status === AppointmentStatus.CANCELLED
          ? {
              appointmentId,
              bookingChannel: 'online',
              seatCounted: false,
              status: AppointmentStatus.CANCELLED,
              cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
            }
          : {
              appointmentId,
              bookingChannel: 'online',
              seatCounted: false,
              status: AppointmentStatus.PENDING,
            };

      const claimed = await tx.appointment.updateMany({
        where: claimWhere,
        data: {
          status: AppointmentStatus.CONFIRMED,
          seatCounted: true,
          slotId: newSlot.slotId,
          doctorId: newSlot.schedule.doctorId,
          appointmentDate: newSlot.slotStartTime,
          appointmentTime: newSlot.slotStartTime,
          cancelledAt: null,
          cancelReason: null,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Lịch hẹn đã được xử lý bởi thao tác khác');
      }

      const reserved = await reserveSlotSeat(tx, newSlot.slotId);
      if (!reserved) {
        throw new ConflictException({
          code: 'SLOT_FULL',
          message: 'Slot mới vừa hết chỗ, vui lòng chọn slot khác',
        });
      }

      const existingSuccess = await tx.payment.findFirst({
        where: { invoiceId: invoice.invoiceId, status: 'success' },
        select: { paymentId: true },
      });
      let paymentCreated = false;
      if (!existingSuccess) {
        await tx.payment.create({
          data: {
            invoiceId: invoice.invoiceId,
            paymentMethod: 'bank_transfer',
            amount: invoice.totalAmount,
            status: 'success',
            paidAt: new Date(),
            receivedByUserId: currentUser.userId,
          },
        });
        paymentCreated = true;
      }

      const updatedAppointment = await tx.appointment.findUniqueOrThrow({
        where: { appointmentId },
        include: { patient: true, doctor: true, slot: true },
      });

      return {
        appointment: updatedAppointment,
        slotId: reserved.slotId,
        slotFull: reserved.status === 'full',
        invoiceId: invoice.invoiceId,
        paymentCreated,
      };
    });

    await this.afterStuckConfirmed(txResult.appointment.appointmentId, txResult.invoiceId, txResult.slotId, txResult.slotFull);

    await this.auditLog?.record({
      actorType: 'user',
      actorUserId: currentUser.userId,
      action: AUDIT_ACTION.UPDATE,
      resourceType: 'appointments',
      resourceId: appointmentId,
      patientId: appointment.patientId,
      outcome: AUDIT_OUTCOME.SUCCESS,
      changes: {
        action: 'stuck_payment_change_slot',
        oldSlotId,
        newSlotId: txResult.slotId,
        oldDoctorId,
        newDoctorId: newSlot.schedule.doctorId,
        invoiceId: txResult.invoiceId,
        paymentCreated: txResult.paymentCreated,
      },
    });

    return txResult.appointment;
  }

  /**
   * POST /appointments/:id/stuck-payment/reject — lễ tân từ chối chứng từ (bắt buộc có lý do).
   * Đặt appointment 'cancelled' kèm cancelReason bắt đầu bằng 'payment_proof_rejected:' để rời danh sách chờ duyệt.
   * Hoàn tiền (nếu có) xử lý ngoài hệ thống.
   */
  async rejectStuckPayment(
    appointmentId: string,
    dto: RejectStuckPaymentDto,
    currentUser: RequestUser,
  ) {
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('Vui lòng nhập lý do từ chối chứng từ');
    }

    const now = getHospitalWallClockNow();
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: { slot: true },
    });
    if (!appointment) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }
    this.assertEligibleForStuckResolution(appointment, now);

    const cancelReason = `${PAYMENT_PROOF_REJECTED_PREFIX}: ${reason}`.slice(0, 255);

    const updated = await this.prisma.$transaction(async (tx) => {
      const claimWhere =
        appointment.status === AppointmentStatus.CANCELLED
          ? {
              appointmentId,
              bookingChannel: 'online',
              seatCounted: false,
              status: AppointmentStatus.CANCELLED,
              cancelReason: UNPAID_EXPIRED_CANCEL_REASON,
            }
          : {
              appointmentId,
              bookingChannel: 'online',
              seatCounted: false,
              status: AppointmentStatus.PENDING,
            };

      const claimed = await tx.appointment.updateMany({
        where: claimWhere,
        data: {
          status: AppointmentStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelReason,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Lịch hẹn đã được xử lý bởi thao tác khác');
      }

      // Chuyển các hoá đơn còn 'pending' (chưa có Payment 'success') sang 'cancelled'.
      if (tx.invoice?.updateMany) {
        await tx.invoice.updateMany({
          where: {
            appointmentId,
            status: 'pending',
            payments: { none: { status: 'success' } },
          },
          data: { status: 'cancelled' },
        });
      }

      return tx.appointment.findUniqueOrThrow({
        where: { appointmentId },
        include: { patient: true, doctor: true, slot: true },
      });
    });

    // Best-effort huỷ các link PayOS còn 'pending' và đánh Payment pending -> 'failed'.
    if (this.paymentService?.cancelPendingLinksForAppointment) {
      await this.paymentService.cancelPendingLinksForAppointment(appointmentId).catch((err) =>
        this.logger.warn(
          `Không huỷ được link PayOS khi từ chối chứng từ cho lịch ${appointmentId}: ${(err as Error).message}`,
        ),
      );
    }

    // Gửi sự kiện để listener gửi email thông báo từ chối tới email mà guest/bệnh nhân đã nhập.
    this.eventEmitter?.emit(
      STUCK_PAYMENT_REJECTED_EVENT,
      new StuckPaymentRejectedEvent(appointmentId, reason),
    );

    await this.auditLog?.record({
      actorType: 'user',
      actorUserId: currentUser.userId,
      action: AUDIT_ACTION.UPDATE,
      resourceType: 'appointments',
      resourceId: appointmentId,
      patientId: appointment.patientId,
      outcome: AUDIT_OUTCOME.SUCCESS,
      changes: {
        action: 'stuck_payment_reject',
        cancelReason,
      },
    });

    return updated;
  }

  private async afterStuckConfirmed(
    appointmentId: string,
    invoiceId: string,
    slotId: string,
    slotFull: boolean,
  ): Promise<void> {
    await this.invoiceService.markPaidIfSettled(invoiceId);
    this.eventEmitter?.emit(
      PREPAID_APPOINTMENT_CONFIRMED_EVENT,
      new PrepaidAppointmentConfirmedEvent(appointmentId, invoiceId),
    );
    if (slotFull) {
      await this.paymentService.cancelPendingLinksForSlot(slotId).catch((err) =>
        this.logger.warn(`Không huỷ được link của slot ${slotId}: ${(err as Error).message}`),
      );
    }
  }
}
