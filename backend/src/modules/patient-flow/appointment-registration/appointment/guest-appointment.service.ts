import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RedisService } from '../../../../redis/redis.service';
import { MailService } from '../../../platform/mail/mail.service';
import { PaymentService } from '../../../payment/payment/payment.service';
import { generateUniqueCode } from '../../../../common/utils/code-generator.util';
import { generateOtp, hashOtp, otpExpiryDate } from '../../../identity-access/auth/common/otp.util';
import { assertOtpValid } from '../../../identity-access/auth/common/otp-validation.util';
import { AppointmentStatus } from '../../../../common/utils/appointment-status.util';
import { assertSlotOpenForOnline } from '../../../../common/utils/online-prepay.util';
import { verifyGuestToken } from '../../../../common/utils/guest-token.util';
import { getHospitalWallClockNow } from '../../../../common/utils/hospital-clock.util';
import { PatientService } from '../patient/patient.service';
import { AppointmentPriority } from './dto/create-appointment.dto';
import { GuestBookingDto } from './dto/guest-booking.dto';
import { GuestVerifyOtpDto } from './dto/guest-verify-otp.dto';
import { GuestAppointmentOtpStore } from './guest-appointment-otp.store';
import {
  BOOKING_EMAIL_TTL_SECONDS,
  bookingEmailKey,
  issueBookingToken,
  requireGuestTokenSecret,
} from './booking-access.util';

const APPOINTMENT_CODE_PREFIX = 'LH';
const GUEST_OTP_RATE_LIMIT = 5;
const GUEST_OTP_RATE_LIMIT_WINDOW_SECONDS = 10 * 60; // 10 phút

function normalizeFullName(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

@Injectable()
export class GuestAppointmentService {
  private readonly logger = new Logger(GuestAppointmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly guestOtpStore: GuestAppointmentOtpStore,
    private readonly patientService: PatientService,
    private readonly paymentService: PaymentService,
  ) { }

  private getOtpExpiryMinutes(): number {
    return Number(this.configService.get<string>('OTP_EXPIRES_MINUTES') ?? 5);
  }

  private async enforceRateLimit(phoneNumber: string) {
    const client = this.redis.getClient();
    const key = `guest-appointment-otp-rl:${phoneNumber}`;

    const attempts = await client.incr(key);
    if (attempts === 1) {
      await client.expire(key, GUEST_OTP_RATE_LIMIT_WINDOW_SECONDS);
    }
    if (attempts > GUEST_OTP_RATE_LIMIT) {
      throw new BadRequestException('Bạn thao tác quá nhiều lần, vui lòng thử lại sau ít phút');
    }
  }

  // POST /appointments/guest/request-otp — Bước 1: validate slot + CCCD, lưu tạm thông tin đặt lịch và gửi OTP qua email.
  async requestOtp(dto: GuestBookingDto) {
    requireGuestTokenSecret(this.configService);

    const slot = await this.prisma.appointmentSlot.findUnique({
      where: { slotId: dto.slotId },
      include: { schedule: true },
    });
    assertSlotOpenForOnline(slot, dto.doctorId);

    const identityNumber = dto.identityNumber.trim();
    const existing = await this.prisma.patient.findUnique({ where: { identityNumber } });
    if (existing && normalizeFullName(existing.fullName) !== normalizeFullName(dto.fullName)) {
      throw new ConflictException('Số CCCD đã tồn tại với họ tên khác, vui lòng kiểm tra lại thông tin');
    }

    await this.enforceRateLimit(dto.phoneNumber);

    const otp = generateOtp();
    const otpCodeHash = await hashOtp(otp);
    const otpExpiresAt = otpExpiryDate(this.getOtpExpiryMinutes());

    await this.guestOtpStore.upsert(GuestAppointmentOtpStore.id(dto.phoneNumber), {
      phoneNumber: dto.phoneNumber,
      email: dto.email,
      appointmentData: dto,
      otpCodeHash,
      otpExpiresAt,
    });

    await this.mailService.sendGuestAppointmentOtpMail(dto.email, otp);

    return {
      message: `Đã gửi mã OTP xác thực tới email ${dto.email}`,
      email: dto.email,
    };
  }

  // POST /appointments/guest/verify-otp — Bước 2: xác thực OTP qua email -> tạo lịch pending, invoice, QR PayOS + accessToken.
  async verifyOtp(dto: GuestVerifyOtpDto) {
    const otpId = GuestAppointmentOtpStore.id(dto.phoneNumber);
    const pending = await this.guestOtpStore.find(otpId);
    if (!pending) {
      throw new BadRequestException('Không tìm thấy yêu cầu xác thực, vui lòng gửi lại mã OTP');
    }

    await assertOtpValid(
      pending,
      dto.otp,
      {
        expired: 'Mã OTP đã hết hạn, vui lòng gửi lại mã OTP',
        maxAttemptsExceeded: 'Bạn đã nhập sai OTP quá số lần cho phép, vui lòng gửi lại mã OTP',
        invalidOtp: 'Mã OTP không chính xác',
      },
      {
        onExpiredOrMaxAttempts: () => this.guestOtpStore.delete(otpId),
        onWrongAttempt: () => this.guestOtpStore.incrementAttempts(otpId).then(() => undefined),
      },
    );

    if (dto.email && dto.email.toLowerCase() !== pending.email.toLowerCase()) {
      throw new BadRequestException('Email không trùng với email đã dùng để gửi yêu cầu OTP');
    }

    const booked = await this.book(pending.appointmentData);
    await this.guestOtpStore.delete(otpId);
    return booked;
  }

  // Tạo lịch 'pending' CHƯA giữ chỗ, lập invoice, trả QR + accessToken (được gọi sau khi verify-otp thành công).
  async book(dto: GuestBookingDto) {
    const secret = requireGuestTokenSecret(this.configService); // thiếu cấu hình thì dừng trước khi tạo gì

    const slot = await this.prisma.appointmentSlot.findUnique({
      where: { slotId: dto.slotId },
      include: { schedule: true },
    });
    assertSlotOpenForOnline(slot, dto.doctorId);

    const appointmentCode = await generateUniqueCode(APPOINTMENT_CODE_PREFIX, async (code) =>
      Boolean(await this.prisma.appointment.findUnique({ where: { appointmentCode: code } })),
    );

    // Hai guest cùng CCCD đặt đồng thời: bên thua bị trùng unique -> chạy lại 1 lần để khớp hồ sơ vừa tạo.
    let appointment: Awaited<ReturnType<GuestAppointmentService['createPending']>>;
    try {
      appointment = await this.createPending(dto, appointmentCode, slot.slotStartTime);
    } catch (err) {
      if (!(err instanceof ConflictException)) throw err;
      appointment = await this.createPending(dto, appointmentCode, slot.slotStartTime);
    }

    try {
      await this.redis
        .getClient()
        .set(bookingEmailKey(appointment.appointmentId), dto.email, 'EX', BOOKING_EMAIL_TTL_SECONDS);
    } catch (err) {
      this.logger.warn(`Không lưu được email đặt lịch ${appointmentCode}: ${(err as Error).message}`);
    }

    const prepay = await this.paymentService.startOnlinePrepay(appointment.appointmentId);

    return {
      ...appointment,
      ...prepay,
      accessToken: issueBookingToken(appointment.appointmentId, slot.slotEndTime, secret),
    };
  }

  // POST /appointments/guest/payment-qr — tạo lại QR bằng accessToken.
  async regeneratePaymentQr(token: string) {
    const appointmentId = await this.resolveTokenAppointmentId(token);
    return this.paymentService.createOnlinePrepayQr(appointmentId);
  }

  // POST /appointments/guest/payment-status — Guest polling trạng thái thanh toán bằng accessToken.
  async getPaymentStatus(token: string) {
    const appointmentId = await this.resolveTokenAppointmentId(token);
    return this.paymentService.syncAppointmentPaymentStatus(appointmentId);
  }

  private async resolveTokenAppointmentId(token: string): Promise<string> {
    const appointmentId = verifyGuestToken(
      token,
      getHospitalWallClockNow(),
      requireGuestTokenSecret(this.configService),
    );
    if (!appointmentId) {
      throw new BadRequestException('Liên kết không hợp lệ hoặc đã hết hạn');
    }
    const exists = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      select: { appointmentId: true },
    });
    if (!exists) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }
    return appointmentId;
  }

  // Khớp hồ sơ theo CCCD + họ tên (KHÔNG ghi đè field nào); chưa có thì tạo hồ sơ 'draft'.
  private createPending(dto: GuestBookingDto, appointmentCode: string, slotStartTime: Date) {
    const identityNumber = dto.identityNumber.trim();
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.patient.findUnique({ where: { identityNumber } });
      if (existing && normalizeFullName(existing.fullName) !== normalizeFullName(dto.fullName)) {
        throw new ConflictException('Số CCCD đã tồn tại với họ tên khác, vui lòng kiểm tra lại thông tin');
      }
      const patient =
        existing ??
        (await this.patientService.createDraftPatientRecord(
          {
            fullName: dto.fullName,
            dateOfBirth: dto.dateOfBirth,
            gender: dto.gender,
            phoneNumber: dto.phoneNumber,
            email: dto.email,
            identityNumber,
          },
          tx,
        ));

      return tx.appointment.create({
        data: {
          appointmentCode,
          bookingChannel: 'online',
          status: AppointmentStatus.PENDING,
          patientId: patient.patientId,
          doctorId: dto.doctorId ?? null,
          slotId: dto.slotId,
          bookedByUserId: null,
          appointmentDate: slotStartTime,
          appointmentTime: slotStartTime,
          reasonForVisit: dto.reasonForVisit,
          // Guest không được tự chọn mức ưu tiên (tránh tự đặt emergency vượt hàng đợi).
          priority: AppointmentPriority.NORMAL,
          seatCounted: false, // chỉ giữ chỗ khi tiền về
        },
      });
    });
  }
}
