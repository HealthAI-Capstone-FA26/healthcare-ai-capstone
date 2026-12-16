import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { ACTOR_ROLE } from '../../../../common/constants/actor-role.constant';
import {
  ACTIVE_DOCTOR_QUEUE_STATUSES,
  DoctorQueueStatus,
  doctorQueueLockKey,
} from '../../../../common/constants/doctor-queue.constants';
import { toDateOnlyUTC } from '../../../../common/constants/queue-ticket.constants';
import { EncounterStatus, isValidEncounterTransition } from '../../../../common/utils/encounter-status.util';
import { getHospitalWallClockNow } from '../../../../common/utils/hospital-clock.util';
import { pickRoundRobin } from '../../../../common/utils/round-robin.util';
import { combineDateWithTimeOfDay } from '../../../../common/utils/schedule-time.util';
import { ActorRoleService } from '../../../identity-access/user/actor-role.service';
import { NotificationService } from '../../../platform/notification/notification.service';

interface DoctorLoad {
  doctorId: string;
  load: number;
}

type AssignmentStrategy = 'preassigned-doctor' | 'round-robin';

// Chỉ các trạng thái "chưa vào khám" mới được điều phối vào hàng đợi bác sĩ.
const ROUTABLE_ENCOUNTER_STATUSES: string[] = [
  EncounterStatus.REGISTERED,
  EncounterStatus.WAITING_FOR_DOCTOR,
];

/**
 * Schema v2 chỉ có 1 chuyên khoa (Tim mạch) nên không còn "đổi khoa"; việc còn lại là điều phối bệnh nhân SAU KHI
 * đã có phiên đo sinh hiệu và CHƯA vào hàng đợi bác sĩ. Quy tắc chọn hàng đợi:
 *  (a) Bệnh nhân ĐÃ ĐƯỢC GÁN SẴN bác sĩ (Encounter.doctorId, hoặc Appointment.doctorId nếu encounter chưa có) và bác sĩ đó
 *      ĐANG HOẠT ĐỘNG (isActive + đang trong ca trực) tại thời điểm chuyển -> xếp vào hàng đợi của chính bác sĩ đó;
 *  (b) Bệnh nhân chưa được gán bác sĩ, HOẶC bác sĩ đã gán không hoạt động tại thời điểm chuyển -> chọn bác sĩ
 *      ĐANG TRONG CA theo thuật toán Round-Robin vòng tròn (dựa trên DoctorQueueEntry được phân công gần nhất trong ngày).
 *
 * Toàn bộ chạy trong 1 transaction, chống race theo pattern của QueueTicketService/TriageQueueService:
 *  (1) pg_advisory_xact_lock theo encounter -> 2 request cùng 1 lượt khám không chạy song song;
 *  (2) pg_advisory_xact_lock theo ngày (hàng đợi bác sĩ chung của phòng khám) -> các request được xử lý TUẦN TỰ,
 *      nên mỗi request đọc tải bác sĩ chính xác rồi mới ghi entry.
 *  Lỗi P2002 (đụng unique [doctorId, doctorQueueDate, queueOrder]) được chuyển thành 409 thân thiện.
 *  KHÔNG retry trong cùng transaction: sau 1 lỗi SQL, Postgres đánh dấu transaction là aborted (25P02).
 */
@Injectable()
export class EncounterDoctorRoutingService {
  private readonly logger = new Logger(EncounterDoctorRoutingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly actorRoleService: ActorRoleService,
    @Optional() private readonly notificationService?: NotificationService,
  ) { }

  // Tách ra để test kiểm soát được "bây giờ".
  protected now(): Date {
    return getHospitalWallClockNow();
  }

  async routeToDoctor(encounterId: string, currentUserId: string) {
    // Điều dưỡng (người vừa đo sinh hiệu) và lễ tân là người điều phối; ADMIN để xử lý sự cố.
    await this.actorRoleService.assertActorRole(currentUserId, [
      ACTOR_ROLE.NURSE,
      ACTOR_ROLE.RECEPTIONIST,
      ACTOR_ROLE.ADMIN,
    ]);

    let routed: Awaited<ReturnType<EncounterDoctorRoutingService['route']>>;
    try {
      // timeout mặc định của Prisma là 5s; DB ở xa thì ~10 câu lệnh có thể vượt (đã gặp thực tế ở seed).
      routed = await this.prisma.$transaction(
        (tx) => this.route(tx, encounterId, currentUserId),
        { maxWait: 10_000, timeout: 30_000 },
      );
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Hàng đợi bác sĩ vừa có thay đổi, vui lòng thử lại');
      }
      throw error;
    }

    // Best-effort: gửi thông báo cho bệnh nhân biết đã được phân công vào hàng đợi của bác sĩ nào.
    if (this.notificationService && routed.patientId) {
      const doctorName =
        [routed.assignedDoctor.title, routed.assignedDoctor.fullName].filter(Boolean).join(' ') ||
        routed.assignedDoctor.doctorCode;
      this.notificationService
        .enqueue({
          recipient: { patientId: routed.patientId },
          notificationType: 'queue_called',
          referenceType: 'doctor_queue_entry',
          referenceId: routed.queueEntry.queueEntryId,
          title: 'Thông báo phân công bác sĩ khám',
          content: `Bạn đã hoàn tất đo sinh hiệu và được phân công khám với ${doctorName} (số thứ tự hàng đợi #${routed.queueEntry.queueOrder}). Vui lòng chờ gọi tên vào phòng khám.`,
          channels: ['in_app', 'zalo_oa', 'email'],
        })
        .catch((err) => {
          this.logger.warn(
            `Không gửi được thông báo phân công bác sĩ cho encounter ${encounterId}: ${(err as Error)?.message}`,
          );
        });
    }

    return routed;
  }

  private async route(
    tx: Prisma.TransactionClient,
    encounterId: string,
    currentUserId: string,
  ) {
    const wallNow = this.now();
    const today = toDateOnlyUTC(wallNow);

    // (1) Serialize theo lượt khám. Mọi kiểm tra trạng thái bên dưới phải đọc SAU khoá này.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`encounter-routing:${encounterId}`}))`;

    const encounter = await tx.encounter.findUnique({
      where: { encounterId },
      include: {
        appointment: { select: { priority: true, bookingChannel: true, doctorId: true } },
        doctorQueueEntry: true,
      },
    });
    if (!encounter) {
      throw new NotFoundException(`Không tìm thấy lượt khám ${encounterId}`);
    }

    if (!ROUTABLE_ENCOUNTER_STATUSES.includes(encounter.status)) {
      throw new BadRequestException(
        `Lượt khám đang ở trạng thái '${encounter.status}', chỉ điều phối được khi đang '${ROUTABLE_ENCOUNTER_STATUSES.join("' hoặc '")}'.`,
      );
    }

    // Nghiệp vụ: chỉ điều phối SAU khi đã đo sinh hiệu.
    const vitalSessionCount = await tx.vitalSignSession.count({ where: { encounterId } });
    if (vitalSessionCount === 0) {
      throw new BadRequestException('Lượt khám chưa có phiên ghi nhận sinh hiệu nào, chưa thể điều phối vào hàng đợi bác sĩ.');
    }

    // Chỉ điều phối khi bệnh nhân CHƯA vào hàng đợi bác sĩ. Đã có DoctorQueueEntry (dù trạng thái nào)
    // nghĩa là đã được điều phối cho 1 bác sĩ -> từ chối.
    if (encounter.doctorQueueEntry) {
      throw new BadRequestException(
        `Bệnh nhân đã được xếp vào hàng đợi bác sĩ (trạng thái '${encounter.doctorQueueEntry.status}'), không thể điều phối lại.`,
      );
    }

    // (2) Serialize theo ngày: từ đây tới hết transaction, không ai khác đổ vào hàng đợi bác sĩ của ngày này.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${doctorQueueLockKey(today)}))`;

    // Bác sĩ được gán sẵn: ưu tiên Encounter.doctorId, nếu chưa có thì lấy từ Appointment.
    const preassignedDoctorId = encounter.doctorId ?? encounter.appointment.doctorId ?? null;

    const selection = await this.selectDoctor(tx, today, wallNow, preassignedDoctorId);
    if (!selection) {
      // Ném TRƯỚC mọi thao tác ghi -> DB giữ nguyên.
      throw new BadRequestException(
        'Hiện không có bác sĩ nào đang trong ca trực, chưa thể xếp bệnh nhân vào hàng đợi.',
      );
    }

    const queueOrder = await this.nextQueueOrder(tx, selection.chosen.doctorId, today);
    const priority = encounter.appointment.priority;

    const entryData = {
      doctorId: selection.chosen.doctorId,
      queueOrder,
      priority,
      // copy từ appointment để sắp xếp ưu tiên: online | walk_in (doctor_follow_up coi như online — đã đặt lịch trước)
      intakeChannel: encounter.appointment.bookingChannel === 'walk_in' ? 'walk_in' : 'online',
      status: DoctorQueueStatus.WAITING,
      doctorQueueDate: today,
      enteredQueueAt: new Date(),
      routedByUserId: currentUserId,
    };

    const queueEntry = await tx.doctorQueueEntry.create({ data: { encounterId, ...entryData } });

    // Vào hàng đợi bác sĩ = đang chờ bác sĩ. Khớp precondition của ClinicalExaminationService.upsert
    // (chỉ nhận waiting_for_doctor / in_progress) nên bác sĩ khám được ngay.
    let nextStatus = encounter.status;
    if (encounter.status === EncounterStatus.REGISTERED) {
      if (!isValidEncounterTransition(encounter.status, EncounterStatus.WAITING_FOR_DOCTOR)) {
        throw new BadRequestException('Không thể chuyển lượt khám sang waiting_for_doctor');
      }
      nextStatus = EncounterStatus.WAITING_FOR_DOCTOR;
    }

    await tx.encounter.update({
      where: { encounterId },
      data: {
        doctorId: selection.chosen.doctorId,
        status: nextStatus,
      },
    });

    // Giữ Appointment đồng bộ với Encounter (createFromCheckin sao chép doctorId từ đây). slotId và QueueTicket
    // được GIỮ NGUYÊN: đó là bản ghi lịch sử của lần đặt/bốc số, bệnh nhân đã check-in nên không còn chỗ nào để trả lại.
    await tx.appointment.update({
      where: { appointmentId: encounter.appointmentId },
      data: { doctorId: selection.chosen.doctorId },
    });

    const doctor = await tx.doctor.findUniqueOrThrow({
      where: { doctorId: selection.chosen.doctorId },
      select: { doctorId: true, doctorCode: true, fullName: true, title: true },
    });

    // Chỉ log ID, không log dữ liệu lâm sàng.
    this.logger.log(
      `Encounter ${encounterId}: bác sĩ ${encounter.doctorId ?? 'null'} -> ${doctor.doctorId} ` +
      `(${selection.strategy}, tải ${selection.chosen.load}, ứng viên ${selection.candidates.length} người), queueOrder ${queueOrder}, bởi user ${currentUserId}`,
    );

    const doctorDisplayName =
      [doctor.title, doctor.fullName].filter(Boolean).join(' ') || doctor.doctorCode;
    const message = `Bệnh nhân đã được phân công vào hàng đợi của ${doctorDisplayName} (thứ tự #${queueOrder})`;

    return {
      encounterId,
      patientId: encounter.patientId,
      previous: {
        doctorId: encounter.doctorId,
        encounterStatus: encounter.status,
      },
      current: {
        doctor,
        encounterStatus: nextStatus,
      },
      assignedDoctor: doctor,
      message,
      queueEntry,
      // Minh bạch để kiểm chứng điều phối: tải từng ứng viên TRƯỚC khi xếp bệnh nhân này + bác sĩ gần nhất.
      assignment: {
        strategy: selection.strategy,
        preassignedDoctorId,
        preassignedDoctorAvailable: selection.preassignedAvailable,
        lastAssignedDoctorId: selection.lastAssignedDoctorId,
        queueLoadBefore: selection.chosen.load,
        tiedCandidates: selection.tiedCount,
        candidates: selection.candidates,
      },
    };
  }

  /**
   * Ứng viên = bác sĩ isActive có ca trực status 'active' hôm nay mà thời điểm hiện tại nằm trong
   * [startTime, endTime]. Tải = số DoctorQueueEntry waiting/called/in_progress của bác sĩ trong ngày.
   *
   * Quy tắc (phase 5):
   *  - Nếu bệnh nhân có bác sĩ đặt sẵn (preassignedDoctorId) và bác sĩ đó vẫn đang isActive -> LUÔN xếp vào
   *    hàng đợi của bác sĩ đó kể cả khi họ vừa hết ca (không rơi vào round-robin hay báo "không có bác sĩ trong ca").
   *  - Nếu chưa có bác sĩ đặt sẵn, hoặc bác sĩ đặt sẵn đã ngưng hoạt động -> Round-Robin giữa các bác sĩ đang trong ca.
   */
  private async selectDoctor(
    tx: Prisma.TransactionClient,
    today: Date,
    wallNow: Date,
    preassignedDoctorId: string | null,
  ) {
    const schedules = await tx.doctorSchedule.findMany({
      where: {
        workDate: today,
        status: 'active',
        doctor: { isActive: true },
      },
      select: { doctorId: true, workDate: true, startTime: true, endTime: true },
    });

    const onShiftDoctorIds = [
      ...new Set(
        schedules
          .filter((s) => {
            const start = combineDateWithTimeOfDay(s.workDate, s.startTime);
            const end = combineDateWithTimeOfDay(s.workDate, s.endTime);
            return wallNow >= start && wallNow <= end;
          })
          .map((s) => s.doctorId),
      ),
    ].sort(); // sort để kết quả không phụ thuộc thứ tự DB trả về (dễ test, dễ tái lập)

    // Bác sĩ đặt sẵn vẫn đang isActive -> luôn ưu tiên xếp vào hàng đợi của họ kể cả khi vừa hết ca.
    let preassignedActiveDoctorId: string | null = null;
    if (preassignedDoctorId) {
      if (onShiftDoctorIds.includes(preassignedDoctorId)) {
        preassignedActiveDoctorId = preassignedDoctorId;
      } else if (typeof tx.doctor?.findUnique === 'function') {
        const doc = await tx.doctor.findUnique({
          where: { doctorId: preassignedDoctorId },
          select: { doctorId: true, isActive: true },
        });
        if (doc?.isActive) {
          preassignedActiveDoctorId = doc.doctorId;
        }
      }
    }

    const loadQueryIds = preassignedActiveDoctorId && !onShiftDoctorIds.includes(preassignedActiveDoctorId)
      ? [...onShiftDoctorIds, preassignedActiveDoctorId].sort()
      : onShiftDoctorIds;

    if (loadQueryIds.length === 0) return null;

    const grouped = await tx.doctorQueueEntry.groupBy({
      by: ['doctorId'],
      where: {
        doctorId: { in: loadQueryIds },
        doctorQueueDate: today,
        status: { in: ACTIVE_DOCTOR_QUEUE_STATUSES },
      },
      _count: { _all: true },
    });
    const loadByDoctor = new Map(grouped.map((g) => [g.doctorId, g._count._all]));

    const candidates: DoctorLoad[] = loadQueryIds.map((doctorId) => ({
      doctorId,
      load: loadByDoctor.get(doctorId) ?? 0,
    }));

    if (preassignedActiveDoctorId) {
      const preassigned = candidates.find((c) => c.doctorId === preassignedActiveDoctorId)!;
      return {
        chosen: preassigned,
        tiedCount: 1,
        candidates,
        strategy: 'preassigned-doctor' as AssignmentStrategy,
        preassignedAvailable: true,
        lastAssignedDoctorId: null as string | null,
      };
    }

    // Chưa gán bác sĩ, hoặc bác sĩ đã gán đã ngưng hoạt động -> chọn bác sĩ trong ca theo Round-Robin.
    if (onShiftDoctorIds.length === 0) return null;
    const onShiftCandidates = candidates.filter((c) => onShiftDoctorIds.includes(c.doctorId));
    const lastEntry = await tx.doctorQueueEntry.findFirst({
      where: { doctorQueueDate: today },
      orderBy: [{ enteredQueueAt: 'desc' }, { queueEntryId: 'desc' }],
      select: { doctorId: true },
    });
    const lastAssignedDoctorId = lastEntry?.doctorId ?? null;
    const chosen = pickRoundRobin(onShiftCandidates, lastAssignedDoctorId, (c) => c.doctorId);
    if (!chosen) return null;
    return {
      chosen,
      tiedCount: 1,
      candidates: onShiftCandidates,
      strategy: 'round-robin' as AssignmentStrategy,
      preassignedAvailable: preassignedDoctorId ? false : null,
      lastAssignedDoctorId,
    };
  }

  // queueOrder là số thứ tự theo BÁC SĨ/ngày (unique [doctorId, doctorQueueDate, queueOrder]).
  private async nextQueueOrder(tx: Prisma.TransactionClient, doctorId: string, doctorQueueDate: Date): Promise<number> {
    const agg = await tx.doctorQueueEntry.aggregate({
      where: { doctorId, doctorQueueDate },
      _max: { queueOrder: true },
    });
    return (agg._max?.queueOrder ?? 0) + 1;
  }
}