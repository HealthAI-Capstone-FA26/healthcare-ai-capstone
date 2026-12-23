import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AppointmentSlot, Prisma } from '@prisma/client';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { PaymentService } from '../../../payment/payment/payment.service';
import { assertSlotOpenForOnline } from '../../../../common/utils/online-prepay.util';
import { issueBookingToken, requireGuestTokenSecret } from './booking-access.util';
import { generateUniqueCode } from '../../../../common/utils/code-generator.util';
import {
  AppointmentStatus,
  canCancelAppointment,
  isValidAppointmentTransition,
} from '../../../../common/utils/appointment-status.util';
import { EncounterStatus } from '../../../../common/utils/encounter-status.util';
import { DoctorQueueStatus } from '../../../../common/constants/doctor-queue.constants';
import { PatientService } from '../patient/patient.service';
import { CreatePatientDto, PatientGender } from '../patient/dto/create-patient.dto';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';
import { hasPermissionScope } from '../../../../common/utils/permission.util';
import { getHospitalWallClockNow } from '../../../../common/utils/hospital-clock.util';
import { releaseSlotSeat, reserveSlotSeat } from '../../../../common/utils/slot-seat.util';
import { AppointmentPriority, CreateAppointmentDto } from './dto/create-appointment.dto';
import { FindAppointmentsQueryDto } from './dto/find-appointments-query.dto';
import { CancelAppointmentDto } from './dto/cancel-appointment.dto';
import { RescheduleAppointmentDto } from './dto/reschedule-appointment.dto';
import { ACTOR_ROLE, roleCodesOfActorRole } from '../../../../common/constants/actor-role.constant';

const APPOINTMENT_CODE_PREFIX = 'LH';

@Injectable()
export class AppointmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly patientService: PatientService,
    private readonly paymentService: PaymentService,
    private readonly configService: ConfigService,
  ) { }

  private generateAppointmentCode(): Promise<string> {
    return generateUniqueCode(APPOINTMENT_CODE_PREFIX, async (code) => {
      const existing = await this.prisma.appointment.findUnique({
        where: { appointmentCode: code },
      });
      return Boolean(existing);
    });
  }

  // POST /appointments (bookingChannel = online) — pending + invoice + trả trước; giữ chỗ khi tiền về.
  async createOnline(dto: CreateAppointmentDto, currentUser: RequestUser) {
    // 1. patientId tồn tại.
    const patient = await this.prisma.patient.findUnique({ where: { patientId: dto.patientId } });
    if (!patient) {
      throw new NotFoundException('Hồ sơ bệnh nhân bạn cần tìm không tồn tại. Hãy tạo hồ sơ trước khi đặt lịch');
    }

    // 2. Hồ sơ chỉ gắn với đúng 1 tài khoản qua Patient.userId.
    // Người đặt lịch phải là chủ tài khoản của hồ sơ bệnh nhân này.
    if (!patient.userId || patient.userId !== currentUser.userId) {
      throw new ForbiddenException(
        'Hồ sơ bệnh nhân này chưa được liên kết với tài khoản của bạn nên không thể đặt lịch.',
      );
    }

    // 3. Slot còn chỗ, đúng bác sĩ, lịch chưa huỷ và còn ít nhất 60 phút.
    const secret = requireGuestTokenSecret(this.configService);
    const slot = await this.prisma.appointmentSlot.findUnique({
      where: { slotId: dto.slotId },
      include: { schedule: true },
    });
    assertSlotOpenForOnline(slot, dto.doctorId);

    const appointmentCode = await this.generateAppointmentCode();

    // Chỉ nhân viên có quyền CREATE:ALL mới được đặt mức ưu tiên (urgent/emergency);
    // bệnh nhân tự đặt online luôn mặc định 'normal' để tránh vượt hàng đợi.
    const canSetPriority = hasPermissionScope(
      currentUser.permissions,
      Resource.APPOINTMENT,
      Action.CREATE,
      Scope.ALL,
    );
    const resolvedPriority = canSetPriority
      ? (dto.priority ?? AppointmentPriority.NORMAL)
      : AppointmentPriority.NORMAL;

    const createdAppointment = await this.prisma.appointment.create({
      data: {
        appointmentCode,
        bookingChannel: 'online',
        status: AppointmentStatus.PENDING,
        patientId: dto.patientId,
        doctorId: dto.doctorId ?? null,
        slotId: dto.slotId,
        bookedByUserId: currentUser.userId,
        appointmentDate: slot.slotStartTime,
        appointmentTime: slot.slotStartTime,
        reasonForVisit: dto.reasonForVisit,
        priority: resolvedPriority,
        seatCounted: false, // chỉ giữ chỗ khi tiền về
      },
    });

    const prepay = await this.paymentService.startOnlinePrepay(createdAppointment.appointmentId);

    return {
      ...createdAppointment,
      ...prepay,
      accessToken: issueBookingToken(createdAppointment.appointmentId, slot.slotEndTime, secret),
    };
  }

  async findById(appointmentId: string, currentUser?: RequestUser) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: {
        patient: true,
        // Không include doctor.user: tránh lộ dữ liệu xác thực của bác sĩ ra HTTP
        doctor: true,
        slot: true,
        queueTicket: true,
      },
    });
    if (!appointment) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }

    if (currentUser) {
      const isStaff =
        hasPermissionScope(currentUser.permissions, Resource.APPOINTMENT, Action.READ, Scope.ALL) ||
        hasPermissionScope(currentUser.permissions, Resource.APPOINTMENT, Action.READ, Scope.GROUP);

      if (!isStaff) {
        const isOwner =
          appointment.bookedByUserId === currentUser.userId ||
          appointment.patient?.userId === currentUser.userId;
        if (!isOwner) {
          throw new ForbiddenException('Bạn không có quyền xem lịch hẹn này');
        }
      }
    }

    return appointment;
  }

  /**
   * Trả về bản tổng hợp đầy đủ của 1 lượt khám gắn với lịch hẹn cho chính chủ hồ sơ hoặc nhân viên.
   */
  async getVisitSummary(appointmentId: string, currentUser: RequestUser) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: {
        patient: true,
        doctor: true,
        slot: true,
        queueTicket: true,
        encounter: {
          include: {
            chiefComplaint: true,
            vitalSignSessions: {
              orderBy: { measuredAt: 'desc' },
              take: 1,
              include: {
                observations: {
                  include: { item: true },
                },
              },
            },
            diagnoses: {
              orderBy: [
                { diagnosisType: 'desc' },
                { isPrimary: 'desc' },
                { diagnosedAt: 'desc' },
              ],
            },
            treatmentConsultation: true,
            diagnosticOrders: {
              orderBy: { orderedAt: 'asc' },
              include: {
                items: {
                  where: { status: { not: 'cancelled' } },
                  include: {
                    service: true,
                    task: {
                      include: {
                        result: {
                          include: {
                            values: {
                              include: { parameter: true },
                            },
                            attachments: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            prescriptions: {
              where: { status: 'signed' },
              orderBy: { signedAt: 'desc' },
              include: {
                items: {
                  include: { drug: true },
                },
              },
            },
            followUpAppointment: {
              include: {
                doctor: true,
                slot: true,
              },
            },
          },
        },
      },
    });

    if (!appointment) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }

    const isStaff =
      hasPermissionScope(currentUser.permissions, Resource.APPOINTMENT, Action.READ, Scope.ALL) ||
      hasPermissionScope(currentUser.permissions, Resource.APPOINTMENT, Action.READ, Scope.GROUP);

    if (!isStaff) {
      const isOwner =
        appointment.bookedByUserId === currentUser.userId ||
        appointment.patient?.userId === currentUser.userId;
      if (!isOwner) {
        throw new ForbiddenException('Bạn không có quyền xem kết quả khám này');
      }
    }

    return appointment;
  }

  // POST /appointments/:id/create-patient — khi đối chiếu không trùng CCCD với suggestedPatient,
  // lễ tân tạo hồ sơ bệnh nhân mới và gắn trực tiếp vào lịch hẹn đã đặt.
  async createPatientForAppointment(appointmentId: string, dto: CreatePatientDto) {
    const appointment = await this.findById(appointmentId);
    if (appointment.patientId) {
      throw new BadRequestException('Lịch hẹn này đã có hồ sơ bệnh nhân');
    }

    return this.prisma.$transaction(async (tx) => {
      const patient = await this.patientService.createMainPatientRecord(dto, tx);
      const updatedAppointment = await tx.appointment.update({
        where: { appointmentId },
        data: {
          patientId: patient.patientId,
          suggestedPatientId: null,
        },
        include: { patient: true },
      });
      return { appointment: updatedAppointment, patient };
    });
  }

  // GET /appointments?patientId=&status=&from=&to=
  async findMany(query: FindAppointmentsQueryDto, currentUser?: RequestUser) {
    // Chỉ người dùng có quyền đọc lịch hẹn phạm vi ALL hoặc GROUP (Lễ tân, Bác sĩ, Admin) mới được xem lịch toàn viện
    const isStaff =
      currentUser &&
      (hasPermissionScope(
        currentUser.permissions,
        Resource.APPOINTMENT,
        Action.READ,
        Scope.ALL,
      ) ||
        hasPermissionScope(
          currentUser.permissions,
          Resource.APPOINTMENT,
          Action.READ,
          Scope.GROUP,
        ));

    const andConditions: Prisma.AppointmentWhereInput[] = [];

    if (query.patientId) {
      andConditions.push({ patientId: query.patientId });
    }
    if (query.status) {
      andConditions.push({ status: query.status });
    }

    // Nếu là bệnh nhân (không phải Staff/Admin xem tất cả), chỉ lấy lịch hẹn do user này đặt hoặc thuộc hồ sơ của user
    if (!isStaff && currentUser) {
      // Schema v2: mỗi tài khoản chỉ gắn với tối đa 1 hồ sơ bệnh nhân (Patient.userId unique).
      const myPatients = await this.prisma.patient.findMany({
        where: { userId: currentUser.userId },
        select: { patientId: true },
      });
      const myPatientIds = myPatients.map((p) => p.patientId);

      andConditions.push({
        OR: [
          { bookedByUserId: currentUser.userId },
          { patientId: { in: myPatientIds } },
        ],
      });
    }

    if (query.from || query.to) {
      const fromStr = query.from ? `${query.from.slice(0, 10)}T00:00:00.000Z` : undefined;
      const toStr = query.to ? `${query.to.slice(0, 10)}T23:59:59.999Z` : undefined;

      andConditions.push({
        appointmentDate: {
          gte: fromStr ? new Date(fromStr) : undefined,
          lte: toStr ? new Date(toStr) : undefined,
        },
      });
    }

    if (query.search?.trim()) {
      const keyword = query.search.trim();
      andConditions.push({
        OR: [
          { appointmentCode: { contains: keyword, mode: 'insensitive' } },
          { patient: { fullName: { contains: keyword, mode: 'insensitive' } } },
          { patient: { phoneNumber: { contains: keyword, mode: 'insensitive' } } },
          { patient: { identityNumber: { contains: keyword, mode: 'insensitive' } } },
        ],
      });
    }

    const where: Prisma.AppointmentWhereInput =
      andConditions.length > 0 ? { AND: andConditions } : {};

    return this.prisma.appointment.findMany({
      where,
      include: {
        patient: true,
        // Không include doctor.user: tránh lộ dữ liệu xác thực của bác sĩ ra HTTP
        doctor: true,
        slot: true,
        queueTicket: true,
      },
      orderBy: { appointmentDate: 'desc' },
    });
  }

  // PATCH /appointments/:id/status — tuân theo state machine dùng chung (Phase 4 & Phase 5).
  // Giữ hàm dùng chung này cho các transition nội bộ (vd: được gọi lại từ confirm/checkIn/...)
  // Không còn expose thẳng qua controller — mỗi transition đã có API + permission riêng.
  private async transitionTo(appointmentId: string, nextStatus: AppointmentStatus) {
    const appointment = await this.findById(appointmentId);

    if (!isValidAppointmentTransition(appointment.status, nextStatus)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái từ '${appointment.status}' sang '${nextStatus}'`,
      );
    }

    return this.prisma.appointment.update({
      where: { appointmentId },
      data: { status: nextStatus },
    });
  }

  /**
   * Schema v2 không còn StaffDepartment: chỉ kiểm tra phòng khám đã có ít nhất 1 điều dưỡng (NURSE)
   * đang hoạt động để tiếp nhận đo sinh hiệu. Chặn xác nhận lịch hẹn nếu chưa có.
   */
  private async assertNurseAvailable() {
    const nurse = await this.prisma.user.findFirst({
      where: {
        status: 'active',
        role: { roleCode: { in: roleCodesOfActorRole(ACTOR_ROLE.NURSE) } },
      },
      select: { userId: true },
    });

    if (!nurse) {
      throw new BadRequestException(
        'Hiện tại chưa có điều dưỡng (Nurse) nào đang hoạt động để tiếp nhận. Vui lòng tạo tài khoản điều dưỡng trước khi xác nhận lịch hẹn.',
      );
    }
  }

  // PATCH /appointments/:id/confirm — reception xác nhận lịch (pending -> confirmed).
  // Lịch online chỉ xác nhận qua thanh toán PayOS hoặc API xử lý thanh toán kẹt (không xác nhận tay ở đây).
  async confirm(appointmentId: string) {
    const appointment = await this.findById(appointmentId);
    if (appointment.bookingChannel === 'online') {
      throw new BadRequestException(
        'Lịch đặt online chỉ được xác nhận qua thanh toán PayOS hoặc API xử lý thanh toán kẹt',
      );
    }

    // Chặn nếu phòng khám chưa có điều dưỡng nào
    await this.assertNurseAvailable();

    return this.transitionTo(appointmentId, AppointmentStatus.CONFIRMED);
  }

  // PATCH /appointments/:id/start — bác sĩ bắt đầu khám (checked_in -> in_progress).
  async start(appointmentId: string) {
    return this.transitionTo(appointmentId, AppointmentStatus.IN_PROGRESS);
  }

  // PATCH /appointments/:id/complete — bác sĩ hoàn tất khám (in_progress -> completed) và đồng bộ Encounter -> finished.
  async complete(appointmentId: string) {
    const appointment = await this.findById(appointmentId);

    if (!isValidAppointmentTransition(appointment.status, AppointmentStatus.COMPLETED)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái từ '${appointment.status}' sang '${AppointmentStatus.COMPLETED}'`,
      );
    }

    // Bắt buộc phải có đơn thuốc đã ký trước khi hoàn tất khám.
    const encounterForRx = await this.prisma.encounter.findUnique({
      where: { appointmentId },
      select: { encounterId: true },
    });
    if (!encounterForRx) {
      throw new BadRequestException('Không thể hoàn tất khám: lịch hẹn chưa có lượt khám (encounter)');
    }
    const signedRx = await this.prisma.prescription.count({
      where: { encounterId: encounterForRx.encounterId, status: 'signed' },
    });
    if (signedRx === 0) {
      throw new BadRequestException(
        'Không thể hoàn tất khám: lượt khám bắt buộc phải có đơn thuốc đã ký (prescription)',
      );
    }

    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      const updatedAppointment = await tx.appointment.update({
        where: { appointmentId },
        data: { status: AppointmentStatus.COMPLETED },
      });

      const encounter = await tx.encounter.findUnique({
        where: { appointmentId },
        select: {
          encounterId: true,
          status: true,
          doctorQueueEntry: { select: { queueEntryId: true } },
        },
      });

      if (encounter) {
        if (
          [EncounterStatus.IN_PROGRESS, EncounterStatus.AWAITING_REVIEW].includes(
            encounter.status as EncounterStatus,
          )
        ) {
          await tx.encounter.update({
            where: { encounterId: encounter.encounterId },
            data: { status: EncounterStatus.FINISHED, finishedAt: now },
          });
        }

        if (encounter.doctorQueueEntry) {
          await tx.doctorQueueEntry.update({
            where: { encounterId: encounter.encounterId },
            data: { status: DoctorQueueStatus.DONE, examEndedAt: now },
          });
        }
      }

      return updatedAppointment;
    });
  }

  // PATCH /appointments/:id/no-show — bệnh nhân không đến (pending/confirmed/checked_in -> no_show).
  async markNoShow(appointmentId: string) {
    return this.transitionTo(appointmentId, AppointmentStatus.NO_SHOW);
  }

  // PATCH /appointments/:id/cancel — chỉ cho phép từ pending/confirmed.
  async cancel(appointmentId: string, dto: CancelAppointmentDto, currentUser?: RequestUser) {
    const appointment = await this.findById(appointmentId);

    if (currentUser) {
      const isStaff = hasPermissionScope(
        currentUser.permissions,
        Resource.APPOINTMENT,
        Action.UPDATE,
        Scope.ALL,
      );
      if (!isStaff && appointment.bookedByUserId !== currentUser.userId) {
        throw new ForbiddenException('Bạn chỉ có thể huỷ lịch hẹn do chính mình đặt');
      }
    }

    if (!canCancelAppointment(appointment.status)) {
      throw new BadRequestException(
        `Không thể huỷ lịch hẹn đang ở trạng thái '${appointment.status}'`,
      );
    }

    // Best-effort huỷ link PayOS đang mở (khi Payment vẫn còn 'pending') trước khi đóng invoice/payment trong tx,
    // tránh bệnh nhân quét QR cũ sau khi đã huỷ lịch.
    if (typeof this.paymentService?.cancelPendingLinksForAppointment === 'function') {
      await this.paymentService.cancelPendingLinksForAppointment(appointmentId).catch(() => undefined);
    }

    return this.prisma.$transaction(async (tx) => {
      const currentInTx =
        typeof tx.appointment?.findUnique === 'function'
          ? await tx.appointment.findUnique({
            where: { appointmentId },
            select: { slotId: true, seatCounted: true },
          })
          : null;
      const effectiveSlotId = currentInTx ? currentInTx.slotId : appointment.slotId;
      const effectiveSeatCounted = currentInTx ? currentInTx.seatCounted : appointment.seatCounted;

      const cancelledAppointment = await tx.appointment.update({
        where: { appointmentId },
        data: {
          status: AppointmentStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: dto.cancelReason,
          // Chỗ (nếu có) được trả ngay bên dưới nên bỏ cờ đã tính chỗ.
          seatCounted: false,
        },
      });

      // Chỉ trả chỗ khi lịch hẹn THỰC SỰ đã được tính vào slot (seatCounted = true): giảm bookedCount
      // và mở lại 'full' -> 'free'; slot 'blocked'/'cancelled' giữ nguyên (xem releaseSlotSeat).
      if (effectiveSlotId && effectiveSeatCounted) {
        await releaseSlotSeat(tx, effectiveSlotId);
      }

      // Huỷ các payment/invoice còn 'pending' của lịch hẹn (giữ nguyên invoice 'paid' / payment 'success'
      // để bảo toàn đối soát tài chính nếu đã thu tiền).
      if (tx.payment?.updateMany) {
        await tx.payment.updateMany({
          where: { invoice: { appointmentId }, status: 'pending' },
          data: { status: 'failed' },
        });
      }
      if (tx.paymentGatewayTransaction?.updateMany) {
        await tx.paymentGatewayTransaction.updateMany({
          where: {
            payment: { invoice: { appointmentId } },
            status: { in: ['initiated', 'pending'] },
          },
          data: { status: 'failed', completedAt: new Date() },
        });
      }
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

      return cancelledAppointment;
    });
  }

  // PATCH /appointments/:id/reschedule — bệnh nhân tự đổi ngày hẹn TÁI KHÁM (do bác sĩ đặt/gợi ý ban đầu).
  async rescheduleFollowUp(appointmentId: string, dto: RescheduleAppointmentDto, currentUser: RequestUser) {
    const appointment = await this.findById(appointmentId);

    // Chỉ áp dụng cho lịch tái khám
    if (appointment.appointmentType !== 'follow_up') {
      throw new BadRequestException('Chỉ có thể tự đổi ngày với lịch hẹn tái khám');
    }

    // Chủ hồ sơ bệnh nhân (hoặc nhân viên có quyền UPDATE:ALL) mới được đổi
    const isStaff = hasPermissionScope(currentUser.permissions, Resource.APPOINTMENT, Action.UPDATE, Scope.ALL);
    if (!isStaff && appointment.patient?.userId !== currentUser.userId) {
      throw new ForbiddenException('Bạn chỉ có thể đổi lịch tái khám của chính mình');
    }

    // Đã check-in/khám/huỷ... thì không đổi được (dùng lại rule của huỷ: chỉ pending/confirmed)
    if (!canCancelAppointment(appointment.status)) {
      throw new BadRequestException(`Không thể đổi lịch hẹn đang ở trạng thái '${appointment.status}'`);
    }

    if (!dto.slotId && !dto.appointmentDate) {
      throw new BadRequestException('Vui lòng chọn slot (slotId) hoặc ngày hẹn mới (appointmentDate)');
    }

    // Xác định ngày/giờ/slot mới
    let newDate: Date;
    let newTime: Date | null = null;
    let newSlot: AppointmentSlot | null = null;

    if (dto.slotId) {
      const slot = await this.prisma.appointmentSlot.findUnique({
        where: { slotId: dto.slotId },
        include: { schedule: true },
      });
      // Slot phải của đúng bác sĩ phụ trách và còn chỗ
      if (!slot || slot.schedule.doctorId !== appointment.doctorId || slot.status !== 'free') {
        throw new BadRequestException('Slot không tồn tại, không thuộc bác sĩ phụ trách, hoặc đã hết chỗ');
      }
      // Lịch làm việc đã bị huỷ thì không cho đổi sang slot này
      if (slot.schedule.status === 'cancelled') {
        throw new BadRequestException('Lịch làm việc của bác sĩ đã bị huỷ, vui lòng chọn khung giờ khác');
      }
      if (slot.slotStartTime.getTime() <= getHospitalWallClockNow().getTime()) {
        throw new BadRequestException('Khung giờ khám này đã kết thúc hoặc không còn khả dụng để đặt lịch');
      }
      if (
        dto.appointmentDate &&
        slot.slotStartTime.toISOString().slice(0, 10) !==
        new Date(dto.appointmentDate).toISOString().slice(0, 10)
      ) {
        throw new BadRequestException('Ngày của slot phải trùng với ngày hẹn mới');
      }
      newSlot = slot;
      newDate = slot.slotStartTime;
      newTime = slot.slotStartTime;
    } else {
      newDate = new Date(dto.appointmentDate!);
      if (isNaN(newDate.getTime())) {
        throw new BadRequestException('Ngày hẹn mới không hợp lệ');
      }
      if (dto.appointmentTime) {
        const t = new Date(`1970-01-01T${dto.appointmentTime}Z`);
        newTime = isNaN(t.getTime()) ? null : t;
      }
    }

    // Không cho dời về quá khứ (so sánh theo ngày)
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    if (newDate < startOfToday) {
      throw new BadRequestException('Ngày hẹn mới phải từ hôm nay trở đi');
    }

    return this.prisma.$transaction(async (tx) => {
      // Trả lại chỗ ở slot cũ, giống logic của cancel(): chỉ khi lịch đã được tính chỗ (seatCounted).
      if (appointment.slotId && appointment.seatCounted) {
        await releaseSlotSeat(tx, appointment.slotId);
      }

      // Giữ chỗ slot mới (nguyên tử, chống đặt trùng khi đầy)
      if (newSlot) {
        const reserved = await reserveSlotSeat(tx, newSlot.slotId);
        if (!reserved) {
          throw new ConflictException('Slot đã đầy, vui lòng chọn slot khác');
        }
      }

      return tx.appointment.update({
        where: { appointmentId },
        data: {
          appointmentDate: newDate,
          appointmentTime: newTime,
          slotId: newSlot ? newSlot.slotId : null, // đổi tay theo ngày thì không gắn slot
          seatCounted: Boolean(newSlot), // chỉ có chỗ khi gắn slot mới (vừa giữ chỗ ở trên)
        },
        include: { patient: true, doctor: true, slot: true },
      });
    });
  }

  /**
   * POST /appointments/:id/payment-qr — Tạo lại QR thanh toán PayOS (hạn 10 phút) cho lịch online
   * của bệnh nhân đã đăng nhập trong thời gian hoá đơn còn hiệu lực (30 phút).
   */
  async regeneratePaymentQr(appointmentId: string, currentUser: RequestUser) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: { patient: { select: { userId: true } } },
    });
    if (!appointment) {
      throw new NotFoundException('Lịch hẹn không tồn tại');
    }

    const canManageAny = hasPermissionScope(
      currentUser.permissions,
      Resource.APPOINTMENT,
      Action.UPDATE,
      Scope.ALL,
    );
    const isOwner =
      appointment.bookedByUserId === currentUser.userId ||
      appointment.patient?.userId === currentUser.userId;

    if (!canManageAny && !isOwner) {
      throw new ForbiddenException('Bạn không có quyền tạo lại mã QR cho lịch hẹn này');
    }

    return this.paymentService.createOnlinePrepayQr(appointmentId);
  }

  /**
   * PATCH /appointments/:id/intake-draft — Lưu (hoặc xóa khi null) nháp thông tin tiếp đón tại quầy
   * (chiefComplaint, identityVerification, consents) để đồng bộ giữa máy Lễ tân và máy Thu ngân.
   */
  async saveIntakeDraft(
    appointmentId: string,
    intakeData: Record<string, unknown> | null | undefined,
  ) {
    const existing = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      select: { appointmentId: true },
    });
    if (!existing) {
      throw new NotFoundException('Lịch hẹn không tồn tại');
    }

    if (intakeData && JSON.stringify(intakeData).length > 512_000) {
      throw new BadRequestException('Dữ liệu tiếp đón tạm vượt quá dung lượng cho phép');
    }

    return this.prisma.appointment.update({
      where: { appointmentId },
      data: {
        pendingIntakeData: intakeData
          ? (intakeData as Prisma.InputJsonValue)
          : Prisma.DbNull,
      },
      select: {
        appointmentId: true,
        pendingIntakeData: true,
      },
    });
  }
}
