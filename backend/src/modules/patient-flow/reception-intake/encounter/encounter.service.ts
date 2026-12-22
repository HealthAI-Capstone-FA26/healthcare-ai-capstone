import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Appointment, Prisma, ReceptionCheckin } from '@prisma/client';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { generateUniqueCode } from '../../../../common/utils/code-generator.util';
import { EncounterStatus, isValidEncounterTransition } from '../../../../common/utils/encounter-status.util';
import { AppointmentStatus } from '../../../../common/utils/appointment-status.util';
import { DoctorQueueStatus } from '../../../../common/constants/doctor-queue.constants';
import { PatientStatus } from '../../../../common/constants/patient-status.constants';
import { MANDATORY_CONSENT_POLICY_TYPES } from '../../../../common/constants/triage-queue.constants';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { MailService } from '../../../platform/mail/mail.service';
import { ConsentService } from '../consent/consent.service';
import { TriageQueueService } from '../triage-queue/triage-queue.service';
import { FindEncountersQueryDto } from './dto/find-encounter-query.dto';

const ENCOUNTER_CODE_PREFIX = 'LK'; // "Lượt Khám" — theo cùng quy ước 2 ký tự với BN/LH/BS

@Injectable()
export class EncounterService {
  private readonly logger = new Logger(EncounterService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly consentService: ConsentService,
    private readonly triageQueueService: TriageQueueService,
    @Optional() private readonly mailService?: MailService,
  ) { }

  private generateEncounterCode(): Promise<string> {
    return generateUniqueCode(ENCOUNTER_CODE_PREFIX, async (code) => {
      const existing = await this.prisma.encounter.findUnique({ where: { encounterCode: code } });
      return Boolean(existing);
    });
  }

  /**
   * Điểm nối Module 2 -> Module 3: được gọi sau khi invoice examination fee của Appointment
   * đã chuyển sang paid. Mỗi appointment chỉ có đúng 1 Encounter (appointmentId unique trên
   * bảng encounters). QueueTicket.done() chỉ kết thúc hàng đợi và lập invoice pending; method
   * createAfterPaidConsultation() mới chuyển appointment sang checked_in và tạo Encounter.
   *
   * - `arrivedAt` lấy từ `checkin.checkinTime` (thời điểm lễ tân thực sự tiếp nhận ở quầy, tạo
   *   trong cùng transaction với done()), KHÔNG dùng default(now()) của schema.
   * - `patientType`: 'new' nếu bệnh nhân CHƯA từng có Encounter nào ở trạng thái 'finished'
   *   trước đó, ngược lại 'returning'. Dùng đúng lúc tạo (trong transaction) để tránh race với
   *   encounter đang tạo cùng lúc của chính bệnh nhân này (không thể tự đếm chính nó vì chưa insert).
   * - `doctorId` lấy từ `appointment.doctorId` (đã được gán trong cùng bước done()), có thể null
   *   nếu luồng nào đó chưa gán bác sĩ tại thời điểm done — cho phép null, DoctorQueueEntry ở
   *   Phase 6 mới là nơi bắt buộc phải có bác sĩ.
   */
  async createFromCheckin(
    tx: Prisma.TransactionClient,
    appointment: Appointment,
    checkin: ReceptionCheckin,
  ) {
    // Appointment ở case "matched nhưng chưa xác nhận" (guest booking, xem
    // GuestAppointmentService/Phase 1-2) có patientId = null cho tới khi lễ tân đối chiếu qua
    // POST /appointments/:id/create-patient. Encounter.patientId là bắt buộc (not null) nên
    // KHÔNG được tạo encounter khi chưa có patientId thật.
    if (!appointment.patientId) {
      throw new BadRequestException(
        'Lịch hẹn chưa xác nhận hồ sơ bệnh nhân, vui lòng tạo/gắn hồ sơ bệnh nhân trước khi check-in',
      );
    }

    if (appointment.status !== AppointmentStatus.CHECKED_IN) {
      throw new BadRequestException(
        `Chỉ có thể tạo encounter khi appointment đang ở trạng thái '${AppointmentStatus.CHECKED_IN}'`,
      );
    }

    const priorFinishedCount = await tx.encounter.count({
      where: { patientId: appointment.patientId, status: EncounterStatus.FINISHED },
    });
    const patientType = priorFinishedCount > 0 ? 'returning' : 'new';

    const existingEncounter = await tx.encounter.findUnique({
      where: { appointmentId: appointment.appointmentId },
    });
    if (existingEncounter) {
      return tx.encounter.update({
        where: { encounterId: existingEncounter.encounterId },
        data: {
          doctorId: appointment.doctorId,
        },
      });
    }

    const encounterCode = await this.generateEncounterCode();

    const createdEncounter = await tx.encounter.create({
      data: {
        appointmentId: appointment.appointmentId,
        patientId: appointment.patientId,
        doctorId: appointment.doctorId,
        encounterCode,
        patientType,
        status: EncounterStatus.ARRIVED,
        arrivedAt: checkin.checkinTime,
      },
    });

    // Gắn encounterId vào invoice phí khám của appointment
    await tx.invoice.updateMany({
      where: { appointmentId: appointment.appointmentId, encounterId: null },
      data: { encounterId: createdEncounter.encounterId },
    });

    return createdEncounter;
  }

  async createAfterPaidConsultation(appointmentId: string) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: {
        encounter: true,
        receptionCheckins: { orderBy: { checkinTime: 'desc' }, take: 1 },
      },
    });
    if (!appointment) {
      throw new NotFoundException('Không tìm thấy lịch hẹn');
    }
    if (!appointment.patientId) {
      throw new BadRequestException('Lịch hẹn chưa có hồ sơ bệnh nhân');
    }
    if (appointment.encounter) {
      return appointment.encounter;
    }
    if (appointment.status !== AppointmentStatus.CONFIRMED) {
      throw new BadRequestException(
        `Chỉ tạo encounter sau thanh toán khi appointment đang ở trạng thái '${AppointmentStatus.CONFIRMED}'`,
      );
    }
    const checkin = appointment.receptionCheckins[0];
    if (!checkin) {
      throw new BadRequestException('Lịch hẹn chưa hoàn tất tiếp nhận tại quầy');
    }

    const paidConsultationInvoice = await this.prisma.invoice.findFirst({
      where: {
        appointmentId,
        status: 'paid',
        items: { some: { examinationFeeId: { not: null } } },
      },
      select: { invoiceId: true },
    });
    if (!paidConsultationInvoice) {
      throw new BadRequestException('Bệnh nhân chưa thanh toán phí khám');
    }

    return this.prisma.$transaction(async (tx) => {
      const checkedInAppointment = await tx.appointment.update({
        where: { appointmentId, status: AppointmentStatus.CONFIRMED },
        data: { status: AppointmentStatus.CHECKED_IN },
      });
      return this.createFromCheckin(tx, checkedInAppointment, checkin);
    });
  }

  /**
   * Điểm nối Module 3 (reception-intake) -> hàng đợi triage cho Module vitals (module3.md mục 5
   * PHASE 1). Kiểm tra đủ 3 điều kiện "đã khai báo xong reception-intake" — ChiefComplaint,
   * PatientIdentityVerification (verified) và Consent active cho từng policyType bắt buộc — rồi
   * chuyển Encounter.status arrived -> registered và xếp vào TriageQueueEntry. Việc chuyển tiếp
   * `waiting_for_doctor` sau khi đo sinh hiệu là TRÁCH NHIỆM CỦA MODULE VITALS, KHÔNG xử lý ở đây.
   *
   * Idempotency: transition arrived -> registered chỉ hợp lệ 1 lần — gọi lần 2 trên cùng encounter
   * (đã ở registered/waiting_for_doctor/...) sẽ bị chặn ngay ở bước kiểm tra status, không tạo
   * trùng TriageQueueEntry (encounterId unique trên bảng này).
   */
  async completeRegistration(encounterId: string, currentUser: RequestUser) {
    const encounter = await this.prisma.encounter.findUnique({
      where: { encounterId },
      include: {
        chiefComplaint: true,
        identityVerifications: { where: { verificationStatus: 'verified' }, take: 1 },
        patient: true,
      },
    });
    if (!encounter) {
      throw new NotFoundException('Không tìm thấy lượt khám');
    }
    if (encounter.status !== EncounterStatus.ARRIVED) {
      throw new BadRequestException(
        `Không thể hoàn tất đăng ký khi encounter đang ở trạng thái '${encounter.status}' (chỉ hợp lệ khi đang 'arrived')`,
      );
    }

    // Gom TẤT CẢ lỗi thiếu sót vào 1 mảng, không throw ngay ở điều kiện đầu tiên, để FE hiển thị
    // đủ 1 lần thay vì bắt lễ tân sửa từng lỗi một (module3.md mục 5 PHASE 1 BƯỚC 4).
    const missing: string[] = [];

    if (!encounter.chiefComplaint) {
      missing.push('Chưa khai báo lý do khám (chief complaint)');
    }

    // Chấp nhận identityVerified = true có sẵn trên Patient (bệnh nhân quen, đã xác minh ở lần
    // khám trước) để tránh bắt xác minh lại mỗi lần — xem module3.md mục 2 "Định danh tính đã
    // xác minh".
    if (encounter.identityVerifications.length === 0 && !encounter.patient.identityVerified) {
      missing.push('Chưa xác minh danh tính bệnh nhân');
    }

    // Schema v2: Invoice gắn với Encounter nên phí khám chỉ lập được sau khi check-in tạo encounter;
    // điều kiện "đã thanh toán phí khám" chuyển về bước hoàn tất tiếp đón (trước khi vào hàng đợi triage).
    const paidConsultationInvoice = await this.prisma.invoice.findFirst({
      where: {
        OR: [
          { encounterId },
          ...(encounter.appointmentId ? [{ appointmentId: encounter.appointmentId }] : []),
        ],
        status: 'paid',
        items: { some: { examinationFeeId: { not: null } } },
      },
      select: { invoiceId: true },
    });
    if (!paidConsultationInvoice) {
      missing.push('Bệnh nhân chưa thanh toán phí khám');
    }

    for (const policyType of MANDATORY_CONSENT_POLICY_TYPES) {
      const hasConsent = await this.consentService.hasActivePolicyConsent(
        encounter.patientId,
        policyType,
      );
      if (!hasConsent) {
        missing.push(`Bệnh nhân chưa đồng ý chính sách bắt buộc: ${policyType}`);
      }
    }

    if (missing.length > 0) {
      throw new BadRequestException({
        message: 'Chưa hoàn tất thủ tục tiếp đón',
        missing,
      });
    }

    return this.prisma.$transaction((tx) =>
      this.completeRegistrationInTx(tx, { encounterId, appointmentId: encounter.appointmentId }),
    );
  }

  /**
   * Thân transaction DÙNG CHUNG của hoàn tất đăng ký (gọi từ completeRegistration và từ check-in online, phase 5):
   * lấy priority, CAS 'arrived' -> 'registered', patient 'draft' -> 'main' (đã 'main' thì giữ nguyên) rồi enqueue triage.
   * Người gọi tự đảm bảo điều kiện đầu vào (chief complaint, danh tính, phí khám, consent) trước khi gọi.
   */
  async completeRegistrationInTx(
    tx: Prisma.TransactionClient,
    target: { encounterId: string; appointmentId: string },
  ) {
    const { encounterId, appointmentId } = target;
    const priority =
      (
        await tx.appointment.findUnique({
          where: { appointmentId },
          select: { priority: true },
        })
      )?.priority ?? 'normal';

    // CAS: kiểm tra lại status = ARRIVED NGAY TRONG transaction. Check ở đầu hàm nằm ngoài
    // transaction nên 2 request đồng thời đều có thể vượt qua; request đến sau sẽ chờ row lock,
    // thấy status đã đổi -> không khớp where -> bị từ chối, không enqueue trùng.
    const updatedEncounter = await tx.encounter
      .update({
        where: { encounterId, status: EncounterStatus.ARRIVED },
        data: { status: EncounterStatus.REGISTERED, registeredAt: new Date() },
      })
      .catch((error) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new BadRequestException(
            "Encounter vừa được hoàn tất đăng ký bởi thao tác khác (không còn ở trạng thái 'arrived')",
          );
        }
        throw error;
      });

    // Hoàn tất đăng ký -> hồ sơ bệnh nhân (draft) trở thành chính thức (main), cùng transaction
    // với việc đưa vào triage queue. Chỉ đổi khi đang 'draft' (online đã main thì bỏ qua).
    await tx.patient.updateMany({
      where: { patientId: updatedEncounter.patientId, status: PatientStatus.DRAFT },
      data: { status: PatientStatus.MAIN },
    });

    const triageQueueEntry = await this.triageQueueService.enqueue(tx, updatedEncounter, priority);

    const nurseUser = tx.user?.findUnique
      ? await tx.user.findUnique({
          where: { userId: triageQueueEntry.assignedNurseUserId },
          select: {
            userId: true,
            email: true,
            profile: { select: { fullName: true } },
          },
        })
      : null;

    const assignedNurse = {
      userId: triageQueueEntry.assignedNurseUserId,
      email: nurseUser?.email ?? null,
      fullName: nurseUser?.profile?.fullName ?? null,
    };
    const nurseDisplayName = assignedNurse.fullName ?? assignedNurse.email ?? assignedNurse.userId;

    return {
      encounter: updatedEncounter,
      triageQueueEntry,
      assignedNurse,
      message: `Đã phân công bệnh nhân cho y tá ${nurseDisplayName} (thứ tự triage #${triageQueueEntry.queueOrder})`,
    };
  }

  /**
   * Kết thúc lượt khám (sau khi bác sĩ đã tư vấn / kê đơn xong ở SE05-SE06):
   * - Encounter.status: in_progress | awaiting_review -> finished (ghi finishedAt)
   * - Appointment.status: -> completed
   * - DoctorQueueEntry.status: waiting | called | in_progress -> done (ghi examEndedAt)
   */
  async finishEncounter(encounterId: string, currentUser?: RequestUser) {
    const encounter = await this.prisma.encounter.findUnique({
      where: { encounterId },
      include: {
        appointment: true,
        doctorQueueEntry: true,
      },
    });
    if (!encounter) {
      throw new NotFoundException('Không tìm thấy lượt khám');
    }

    if (currentUser?.userId) {
      const doctor = await this.prisma.doctor.findUnique({
        where: { userId: currentUser.userId },
        select: { doctorId: true },
      });
      if (doctor && encounter.doctorId && encounter.doctorId !== doctor.doctorId) {
        throw new ForbiddenException('Bạn chỉ có thể kết thúc lượt khám do chính mình phụ trách');
      }
    }

    if (!isValidEncounterTransition(encounter.status, EncounterStatus.FINISHED)) {
      throw new BadRequestException(
        `Không thể kết thúc lượt khám khi đang ở trạng thái '${encounter.status}' (chỉ hợp lệ khi đang '${EncounterStatus.IN_PROGRESS}' hoặc '${EncounterStatus.AWAITING_REVIEW}')`,
      );
    }

    // Bắt buộc phải có đơn thuốc đã ký trước khi kết thúc lượt khám.
    const signedRx = await this.prisma.prescription.count({
      where: { encounterId, status: 'signed' },
    });
    if (signedRx === 0) {
      throw new BadRequestException(
        'Không thể kết thúc lượt khám: bắt buộc phải có đơn thuốc đã ký (prescription)',
      );
    }

    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      const updatedEncounter = await tx.encounter
        .update({
          where: {
            encounterId,
            status: { in: [EncounterStatus.IN_PROGRESS, EncounterStatus.AWAITING_REVIEW] },
          },
          data: {
            status: EncounterStatus.FINISHED,
            finishedAt: now,
          },
        })
        .catch((error) => {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
            throw new BadRequestException(
              'Lượt khám vừa được cập nhật bởi thao tác khác (không còn ở trạng thái cho phép kết thúc)',
            );
          }
          throw error;
        });

      const updatedAppointment = await tx.appointment.update({
        where: { appointmentId: encounter.appointmentId },
        data: { status: AppointmentStatus.COMPLETED },
      });

      const updatedDoctorQueueEntry = encounter.doctorQueueEntry
        ? await tx.doctorQueueEntry.update({
            where: { encounterId },
            data: {
              status: DoctorQueueStatus.DONE,
              examEndedAt: now,
            },
          })
        : null;

      return {
        encounter: updatedEncounter,
        appointment: updatedAppointment,
        doctorQueueEntry: updatedDoctorQueueEntry,
      };
    });
  }

  /**
   * Gửi email hướng dẫn đăng ký tài khoản & liên kết hồ sơ cho bệnh nhân chưa có tài khoản web
   * (best-effort: không bao giờ throw để không ảnh hưởng luồng kết thúc lượt khám).
   */
  async sendPortalGuideEmailIfUnlinked(patientId: string): Promise<{ sent: boolean; reason?: string }> {
    try {
      if (!this.mailService) {
        return { sent: false, reason: 'MAIL_SERVICE_UNAVAILABLE' };
      }
      const patient = await this.prisma.patient.findUnique({
        where: { patientId },
        select: { email: true, userId: true },
      });
      if (!patient) {
        return { sent: false, reason: 'PATIENT_NOT_FOUND' };
      }
      if (patient.userId) {
        return { sent: false, reason: 'ALREADY_LINKED' };
      }
      const email = patient.email?.trim();
      if (!email) {
        return { sent: false, reason: 'NO_EMAIL' };
      }

      await this.mailService.sendPatientPortalGuideMail(email);
      return { sent: true };
    } catch (err) {
      this.logger.warn(`Gửi email hướng dẫn cổng bệnh nhân thất bại (patientId=${patientId}): ${err}`);
      return { sent: false, reason: err instanceof Error ? err.message : 'UNKNOWN_ERROR' };
    }
  }

  async findById(encounterId: string) {
    const encounter = await this.prisma.encounter.findUnique({
      where: { encounterId },
      include: {
        chiefComplaint: true,
        identityVerifications: { orderBy: { verifiedAt: 'desc' } },
        doctorQueueEntry: true,
        triageQueueEntry: {
          include: {
            assignedNurseUser: {
              select: {
                userId: true,
                email: true,
                profile: { select: { fullName: true } },
              },
            },
          },
        },
        consents: true,
        patient: true,
        doctor: true,
        vitalSignSessions: {
          orderBy: { createdAt: 'desc' },
          include: { observations: { include: { item: true } } },
        },
        diagnosticOrders: {
          select: {
            orderId: true,
            items: {
              where: {
                status: { not: 'cancelled' },
                invoiceItem: { is: null },
              },
              select: { orderItemId: true },
            },
          },
        },
      },
    });
    if (!encounter) {
      throw new NotFoundException('Không tìm thấy lượt khám');
    }
    return encounter;
  }

  // GET /encounters?patientId=&doctorId=&status=&date=&from=&to= — tra cứu lịch sử lượt khám của 1 bệnh nhân, hoặc lọc
  // theo trạng thái / bác sĩ / ngày cho màn hình vận hành của lễ tân / bác sĩ.
  async findMany(query: FindEncountersQueryDto) {
    let arrivedAtFilter: Prisma.DateTimeFilter | undefined;

    if (query.date) {
      const start = new Date(`${query.date}T00:00:00.000Z`);
      const end = new Date(`${query.date}T23:59:59.999Z`);
      if (!isNaN(start.getTime()) && !isNaN(end.getTime())) {
        arrivedAtFilter = {
          gte: start,
          lte: end,
        };
      }
    } else if (query.from || query.to) {
      const filter: Prisma.DateTimeFilter = {};
      if (query.from) {
        const start = new Date(`${query.from}T00:00:00.000Z`);
        if (!isNaN(start.getTime())) filter.gte = start;
      }
      if (query.to) {
        const end = new Date(`${query.to}T23:59:59.999Z`);
        if (!isNaN(end.getTime())) filter.lte = end;
      }
      if (Object.keys(filter).length > 0) {
        arrivedAtFilter = filter;
      }
    }

    const where: Prisma.EncounterWhereInput = {
      ...(query.patientId && { patientId: query.patientId }),
      ...(query.doctorId && { doctorId: query.doctorId }),
      ...(query.status && { status: query.status }),
      ...(arrivedAtFilter && { arrivedAt: arrivedAtFilter }),
    };

    return this.prisma.encounter.findMany({
      where,
      orderBy: { arrivedAt: 'desc' },
      include: {
        chiefComplaint: true,
        doctorQueueEntry: true,
        triageQueueEntry: {
          include: {
            assignedNurseUser: {
              select: {
                userId: true,
                email: true,
                profile: { select: { fullName: true } },
              },
            },
          },
        },
        patient: true,
        doctor: true,
        vitalSignSessions: {
          orderBy: { createdAt: 'desc' },
          include: { observations: { include: { item: true } } },
        },
        diagnosticOrders: {
          select: {
            orderId: true,
            items: {
              where: {
                status: { not: 'cancelled' },
                invoiceItem: { is: null },
              },
              select: { orderItemId: true },
            },
          },
        },
      },
    });
  }
}