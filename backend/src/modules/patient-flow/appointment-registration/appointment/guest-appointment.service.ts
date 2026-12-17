import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RedisService } from '../../../../redis/redis.service';
import { PaymentService } from '../../../payment/payment/payment.service';
import { generateUniqueCode } from '../../../../common/utils/code-generator.util';
import { AppointmentStatus } from '../../../../common/utils/appointment-status.util';
import { assertSlotOpenForOnline } from '../../../../common/utils/online-prepay.util';
import { verifyGuestToken } from '../../../../common/utils/guest-token.util';
import { getHospitalWallClockNow } from '../../../../common/utils/hospital-clock.util';
import { PatientService } from '../patient/patient.service';
import { AppointmentPriority } from './dto/create-appointment.dto';
import { GuestBookingDto } from './dto/guest-booking.dto';
import {
  BOOKING_EMAIL_TTL_SECONDS,
  bookingEmailKey,
  issueBookingToken,
  requireGuestTokenSecret,
} from './booking-access.util';

const APPOINTMENT_CODE_PREFIX = 'LH';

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
    private readonly patientService: PatientService,
    private readonly paymentService: PaymentService,
  ) { }

  // POST /appointments/guest — tạo lịch 'pending' CHƯA giữ chỗ, lập invoice, trả QR + accessToken.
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
          doctorId: dto.doctorId,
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
