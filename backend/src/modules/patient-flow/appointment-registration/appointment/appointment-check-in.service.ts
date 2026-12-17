import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { AppointmentStatus } from '../../../../common/utils/appointment-status.util';
import { evaluateCheckInWindow } from '../../../../common/utils/check-in-window.util';
import { getHospitalWallClockNow } from '../../../../common/utils/hospital-clock.util';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { InvoiceService } from '../../../payment/invoice/invoice.service';
import { ChiefComplaintService } from '../../reception-intake/chief-complaint/chief-complaint.service';
import { ChiefComplaintInputChannel } from '../../reception-intake/chief-complaint/dto/upsert-chief-complaint.dto';
import { SignatureType } from '../../reception-intake/consent/dto/create-consent.dto';
import { ConsentService } from '../../reception-intake/consent/consent.service';
import { EncounterService } from '../../reception-intake/encounter/encounter.service';
import { IdentityVerificationService } from '../../reception-intake/identity-verification/identity-verification.service';
import { CheckInAppointmentDto } from './dto/check-in-appointment.dto';

export interface CheckInRequestContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

// Chuẩn hoá SĐT VN về dạng 0xxxxxxxxx để so khớp (+84 / 84 / 0).
function normalizePhone(input: string | null | undefined): string {
  let digits = (input ?? '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('84')) digits = `0${digits.slice(2)}`;
  return digits;
}

/**
 * Check-in thống nhất (phase 5) — PATCH /appointments/:id/check-in, nhận biết theo loại lịch:
 *  - ONLINE (confirmed + đã giữ chỗ): trong MỘT transaction tạo ReceptionCheckin, ghi consent + lý do khám + xác minh danh
 *    tính, tạo Encounter, chuyển 'checked_in', rồi hoàn tất đăng ký (arrived -> registered, vào hàng đợi triage).
 *  - FOLLOW-UP (pending, chỗ đã tính từ lúc bác sĩ tạo lịch): đối chiếu, chuyển 'confirmed', tạo ReceptionCheckin và lập
 *    hoá đơn tại quầy. KHÔNG tạo encounter: sau khi trả tiền đi tiếp luồng walk-in (createAfterPaidConsultation ...).
 * Luật giờ: trước giờ slot -> từ chối; tới hết phút cuối của slot -> cho; sau đó -> lưu no_show (commit TRƯỚC khi báo lỗi).
 */
@Injectable()
export class AppointmentCheckInService {
  private readonly logger = new Logger(AppointmentCheckInService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encounterService: EncounterService,
    private readonly consentService: ConsentService,
    private readonly chiefComplaintService: ChiefComplaintService,
    private readonly identityVerificationService: IdentityVerificationService,
    private readonly invoiceService: InvoiceService,
  ) { }

  async checkIn(
    appointmentId: string,
    dto: CheckInAppointmentDto,
    currentUser: RequestUser,
    ctx: CheckInRequestContext = {},
  ) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: { patient: true, slot: true },
    });
    if (!appointment) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }

    if (appointment.bookingChannel === 'walk_in') {
      throw new BadRequestException(
        'Lịch hẹn at-hospital được tạo ngầm lúc lễ tân tiếp nhận số thứ tự (QueueTicket done), không dùng check-in',
      );
    }
    const isFollowUp = appointment.appointmentType === 'follow_up';
    if (!isFollowUp && appointment.bookingChannel !== 'online') {
      throw new BadRequestException(`Không hỗ trợ check-in cho lịch kênh '${appointment.bookingChannel}'`);
    }

    // Online: đã trả tiền + giữ chỗ (confirmed, seatCounted). Tái khám: pending (chỗ đã tính lúc bác sĩ tạo lịch).
    const expectedStatus = isFollowUp ? AppointmentStatus.PENDING : AppointmentStatus.CONFIRMED;
    if (appointment.status !== expectedStatus) {
      throw new BadRequestException(
        `Chỉ có thể check-in khi lịch hẹn đang ở trạng thái '${expectedStatus}', hiện tại là '${appointment.status}'`,
      );
    }
    if (!isFollowUp && !appointment.seatCounted) {
      throw new BadRequestException('Lịch online chưa được giữ chỗ (chưa thanh toán), không thể check-in');
    }
    if (!appointment.patient) {
      throw new BadRequestException('Lịch hẹn chưa có hồ sơ bệnh nhân, không thể check-in');
    }

    this.assertIdentityMatches(appointment.patient, dto);

    // Luật giờ. 'late' phải LƯU no_show và COMMIT trước khi báo lỗi (nằm ngoài mọi transaction).
    const window = evaluateCheckInWindow(appointment, appointment.slot, getHospitalWallClockNow());
    if (window === 'too_early') {
      throw new BadRequestException('Chưa đến giờ khám của lịch hẹn, chưa thể check-in');
    }
    if (window === 'late') {
      await this.prisma.appointment.updateMany({
        where: { appointmentId, status: expectedStatus },
        data: { status: AppointmentStatus.NO_SHOW },
      });
      throw new BadRequestException({
        code: 'CHECKIN_WINDOW_PASSED',
        message: 'Đã quá giờ khám của lịch hẹn, lịch được đánh dấu no_show. Vui lòng hướng dẫn bệnh nhân đặt/đến lại',
      });
    }

    return isFollowUp
      ? this.checkInFollowUp(appointment, dto, currentUser)
      : this.checkInOnline(appointment, dto, currentUser, ctx);
  }

  // Đối chiếu CCCD + SĐT với hồ sơ. Hồ sơ thiếu CCCD/SĐT thì không có gì để đối chiếu -> từ chối rõ ràng.
  private assertIdentityMatches(
    patient: { identityNumber: string | null; phoneNumber: string | null },
    dto: CheckInAppointmentDto,
  ): void {
    if (!patient.identityNumber || !patient.phoneNumber) {
      throw new BadRequestException(
        'Hồ sơ bệnh nhân chưa có đủ CCCD và số điện thoại để đối chiếu, vui lòng cập nhật hồ sơ trước khi check-in',
      );
    }
    const idMatches = patient.identityNumber.trim() === dto.identityNumber.trim();
    const phoneMatches = normalizePhone(patient.phoneNumber) === normalizePhone(dto.phoneNumber);
    if (!idMatches || !phoneMatches) {
      throw new BadRequestException('CCCD hoặc số điện thoại không khớp với hồ sơ của lịch hẹn');
    }
  }

  private async checkInOnline(
    appointment: NonNullable<Awaited<ReturnType<AppointmentCheckInService['loadForType']>>>,
    dto: CheckInAppointmentDto,
    currentUser: RequestUser,
    ctx: CheckInRequestContext,
  ) {
    const reasonForVisit = (dto.reasonForVisit ?? appointment.reasonForVisit)?.trim();
    if (!reasonForVisit) {
      throw new BadRequestException('Cần cung cấp lý do khám (reasonForVisit) để ghi nhận khi check-in');
    }
    const appointmentId = appointment.appointmentId;

    return this.prisma.$transaction(async (tx) => {
      // CAS: 2 lễ tân bấm đồng thời thì chỉ 1 request chuyển được confirmed -> checked_in.
      const claimed = await tx.appointment.updateMany({
        where: {
          appointmentId,
          bookingChannel: 'online',
          status: AppointmentStatus.CONFIRMED,
          seatCounted: true,
        },
        data: { status: AppointmentStatus.CHECKED_IN },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Lịch hẹn vừa được check-in bởi thao tác khác');
      }
      const checkedInAppointment = await tx.appointment.findUniqueOrThrow({ where: { appointmentId } });

      const checkin = await tx.receptionCheckin.create({
        data: {
          appointmentId,
          receptionStaffUserId: currentUser.userId,
          counterNumber: dto.counterNumber,
        },
      });

      const encounter = await this.encounterService.createFromCheckin(tx, checkedInAppointment, checkin);

      await this.identityVerificationService.recordVerifiedInTx(
        tx,
        encounter.encounterId,
        encounter.patientId,
        currentUser.userId,
      );
      const signedConsents = await this.consentService.signMandatoryPoliciesInTx(tx, {
        patientId: encounter.patientId,
        encounterId: encounter.encounterId,
        accepted: dto.consentAccepted === true,
        signatureType: dto.consentSignatureType ?? SignatureType.CHECKBOX_CLICK,
        signatureDataUrl: dto.consentSignatureDataUrl,
        consents: dto.consents,
        witnessUserId: currentUser.userId,
        ipAddress: ctx.ipAddress,
        deviceInfo: ctx.userAgent,
      });
      await this.chiefComplaintService.upsertInTx(
        tx,
        encounter.encounterId,
        {
          reasonForVisit,
          symptoms: dto.symptoms,
          symptomOnsetDate: dto.symptomOnsetDate,
          painLevel: dto.painLevel,
          inputChannel: ChiefComplaintInputChannel.RECEPTIONIST_ASSISTED,
        },
        currentUser.userId,
      );

      const registered = await this.encounterService.completeRegistrationInTx(tx, {
        encounterId: encounter.encounterId,
        appointmentId,
      });

      return { appointment: checkedInAppointment, checkin, consents: signedConsents, ...registered };
    });
  }

  private async checkInFollowUp(
    appointment: NonNullable<Awaited<ReturnType<AppointmentCheckInService['loadForType']>>>,
    dto: CheckInAppointmentDto,
    currentUser: RequestUser,
  ) {
    const appointmentId = appointment.appointmentId;

    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.appointment.updateMany({
        where: { appointmentId, appointmentType: 'follow_up', status: AppointmentStatus.PENDING },
        data: { status: AppointmentStatus.CONFIRMED },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Lịch tái khám vừa được check-in bởi thao tác khác');
      }
      const confirmed = await tx.appointment.findUniqueOrThrow({ where: { appointmentId } });
      const checkin = await tx.receptionCheckin.create({
        data: {
          appointmentId,
          receptionStaffUserId: currentUser.userId,
          counterNumber: dto.counterNumber,
        },
      });
      return { appointment: confirmed, checkin };
    });

    // Lập hoá đơn tại quầy (loại phí follow_up). Giống QueueTicketService.done(): lỗi lập hoá đơn không làm hỏng việc
    // tiếp nhận, nhưng phải log; lễ tân có thể lập lại bằng POST /invoices/generate.
    let invoice: any = null;
    try {
      invoice = await this.invoiceService.generate({ appointmentId });
    } catch (error) {
      this.logger.error(
        `Không lập được hoá đơn phí khám tái khám cho appointment ${appointmentId}: ${(error as Error)?.message}`,
      );
      invoice = await this.prisma.invoice.findFirst({
        where: { appointmentId, status: { not: 'cancelled' } },
        orderBy: { createdAt: 'desc' },
      });
    }

    return { ...result, invoice };
  }

  // Chỉ để suy ra kiểu cho tham số của 2 hàm trên (không gọi lúc chạy).
  private loadForType(appointmentId: string) {
    return this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: { patient: true, slot: true },
    });
  }
}
