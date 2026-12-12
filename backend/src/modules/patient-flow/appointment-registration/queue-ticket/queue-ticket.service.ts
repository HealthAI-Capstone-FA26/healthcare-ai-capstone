import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Appointment, Prisma, QueueTicket } from '@prisma/client';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RedisService } from '../../../../redis/redis.service';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import {
  compareQueueTickets,
  QueueTicketPrefix,
  QueueTicketStatus,
  toDateOnlyUTC,
} from '../../../../common/constants/queue-ticket.constants';
import {
  AppointmentStatus,
  isValidAppointmentTransition,
} from '../../../../common/utils/appointment-status.util';
import { combineDateWithTimeOfDay } from '../../../../common/utils/schedule-time.util';
import { generateUniqueCode } from '../../../../common/utils/code-generator.util';
import { getHospitalWallClockNow } from '../../../../common/utils/hospital-clock.util';
import { InvoiceService } from '../../../payment/invoice/invoice.service';
import { NotificationService } from '../../../platform/notification/notification.service';
import { QUEUE_TICKET_EVENT, QueueTicketEventName, QueueTicketEventPayload } from './queue-ticket.events';
import { PatientService } from '../patient/patient.service';
import { CallQueueTicketDto } from './dto/call-queue-ticket.dto';
import { ServeQueueTicketDto } from './dto/serve-queue-ticket.dto';
import { FindQueueTicketsQueryDto } from './dto/find-queue-tickets-query.dto';

const WALK_IN_TICKET_RATE_LIMIT = 30;
const WALK_IN_TICKET_RATE_WINDOW_SECONDS = 60;

@Injectable()
export class QueueTicketService {
  private readonly logger = new Logger(QueueTicketService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly patientService: PatientService, // [MỚI] tạo hồ sơ BN at-hospital ngay lúc done()
    private readonly invoiceService: InvoiceService, // lập hoá đơn phí khám trước khi tạo encounter
    private readonly eventEmitter: EventEmitter2, // đẩy realtime tới màn hình hiển thị hàng đợi (QueueTicketGateway)
    private readonly notificationService: NotificationService, // thông báo 'queue_called' đa kênh cho bệnh nhân
    @Optional() private readonly redis?: RedisService, // rate-limit endpoint public kiosk bốc số
  ) { }

  private ticketLabel(ticket: Pick<QueueTicket, 'ticketPrefix' | 'ticketNumber'>): string {
    return `${ticket.ticketPrefix}${String(ticket.ticketNumber).padStart(3, '0')}`;
  }

  /** Phát event realtime SAU KHI dữ liệu đã commit. Lỗi ở đây không bao giờ được làm hỏng nghiệp vụ gọi số. */
  private async emitQueueEvent(name: QueueTicketEventName, ticket: QueueTicket): Promise<void> {
    try {
      const waitingCount = await this.prisma.queueTicket.count({
        where: { ticketDate: ticket.ticketDate, status: QueueTicketStatus.WAITING },
      });
      const payload: QueueTicketEventPayload = {
        ticketId: ticket.ticketId,
        ticketLabel: this.ticketLabel(ticket),
        ticketPrefix: ticket.ticketPrefix,
        ticketNumber: ticket.ticketNumber,
        ticketDate: ticket.ticketDate.toISOString().slice(0, 10),
        status: ticket.status,
        counterNumber: ticket.counterNumber,
        calledAt: ticket.calledAt?.toISOString() ?? null,
        waitingCount,
      };
      this.eventEmitter.emit(name, payload);
    } catch {
      // best-effort: màn hình sẽ tự đồng bộ lại bằng snapshot khi subscribe.
    }
  }


  // [MỚI] Mã lịch hẹn cho appointment walk_in tạo ngầm ở done() (cùng prefix 'LH' với AppointmentService).
  // Không inject AppointmentService vì nó đã inject QueueTicketService -> vòng phụ thuộc.
  private generateAppointmentCode(): Promise<string> {
    return generateUniqueCode('LH', async (code) => {
      const existing = await this.prisma.appointment.findUnique({ where: { appointmentCode: code } });
      return Boolean(existing);
    });
  }

  /**
   * Sinh ticketNumber tiếp theo theo (prefix, date) và tạo QueueTicket cho 1
   * appointment vừa tạo. PHẢI chạy trong cùng transaction với bước tạo Appointment (nhận `tx`
   * từ nơi gọi — xem AppointmentService.createAtHospital), 1 appointment at_hospital luôn đi
   * kèm đúng 1 ticket, không tách rời 2 bước (Phase 5).
   *
   * Chống race condition 2 lớp: (1) advisory lock theo key (prefix, date) để
   * serialize các transaction cùng sinh số cho cùng 1 ngày/kênh; (2) bắt lỗi vi phạm unique
   * constraint DB ([ticketPrefix, ticketDate, ticketNumber]) và retry 1 lần, phòng
   * trường hợp advisory lock không khả dụng (ví dụ chạy trên connection pooler không hỗ trợ).
   */
  async issueTicketForAppointment(
    tx: Prisma.TransactionClient,
    appointment: Appointment,
    prefix: QueueTicketPrefix,
  ): Promise<QueueTicket> {
    return this.createTicket(tx, prefix, appointment.appointmentId);
  }

  // [MỚI] Bốc số at-hospital (prefix B): bệnh nhân chưa có hồ sơ/appointment gì cả, ticket chỉ giữ chỗ
  // trong hàng đợi (appointmentId = null). Appointment walk_in + patient được tạo ngầm ở done().
  async issueWalkInTicket(clientIp?: string): Promise<QueueTicket> {
    await this.enforceWalkInRateLimit(clientIp);
    const ticket = await this.prisma.$transaction((tx) =>
      this.createTicket(tx, QueueTicketPrefix.AT_HOSPITAL, null),
    );
    await this.emitQueueEvent(QUEUE_TICKET_EVENT.ISSUED, ticket);
    return ticket;
  }

  private async enforceWalkInRateLimit(clientIp?: string): Promise<void> {
    if (!this.redis || !clientIp) return;
    try {
      const client = this.redis.getClient();
      const key = `queue-ticket:walk-in-rl:${clientIp}`;
      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, WALK_IN_TICKET_RATE_WINDOW_SECONDS);
      }
      if (count > WALK_IN_TICKET_RATE_LIMIT) {
        throw new HttpException(
          'Bạn thao tác bốc số quá nhanh, vui lòng thử lại sau ít phút',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.warn(`Bỏ qua rate-limit bốc số do lỗi Redis: ${(err as Error)?.message}`);
    }
  }

  // Phần sinh số + chống race giữ nguyên như cũ, chỉ khác appointmentId có thể null (walk-in).
  private async createTicket(
    tx: Prisma.TransactionClient,
    prefix: QueueTicketPrefix,
    appointmentId: string | null,
  ): Promise<QueueTicket> {
    // Ticket luôn đại diện cho hàng đợi CỦA NGÀY BỆNH NHÂN THẬT SỰ CÓ MẶT tại khoa, không phải
    // ngày tạo appointment. Với at_hospital 2 mốc này trùng nhau (tạo lúc nào đến lúc đó) nên
    // trước đây dùng appointment.createdAt không lộ bug; với online thì appointment có thể được
    // TẠO/đặt trước nhiều ngày rồi mới đến, nên bắt buộc phải dùng ngày hiện tại tại đây.
    const ticketDate = toDateOnlyUTC(getHospitalWallClockNow());
    const lockKey = `queue-ticket:${prefix}:${ticketDate.toISOString().slice(0, 10)}`;

    // pg_advisory_xact_lock tự release khi transaction kết thúc (commit/rollback).
    //cái nào vào trc thì dùng trc, tạo ra 1 ổ khóa để cống race condition 
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const ticketNumber = await this.nextTicketNumber(tx, prefix, ticketDate);

      try {
        return await tx.queueTicket.create({
          data: {
            appointmentId,
            ticketPrefix: prefix,
            ticketDate,
            ticketNumber,
            status: QueueTicketStatus.WAITING,
          },
        });
      } catch (error) {
        const isUniqueConflict =
          error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';// lỗi P2002 là trùng số trong prisma postgre
        if (!isUniqueConflict || attempt === 1) {// Lỗi này nếu không phải thử lại attempt=1 hoặc trùng số thì quăng lỗi ra, tránh chạy liên tụ gây nặng app
          throw error;
        }
        // Đụng unique constraint dù đã có advisory lock (hiếm) -> retry 1 lần với số mới.
      }
    }

    throw new BadRequestException('Không thể sinh số thứ tự hàng đợi, vui lòng thử lại');
  }
  //Tìm số lớn nhất để biết thứ tự cấp là bao nhiêu(ví dụ đầu ngày chưa có ai thì null --> sẽ bắt đầu từ 1)
  private async nextTicketNumber(
    tx: Prisma.TransactionClient,
    prefix: string,
    ticketDate: Date,
  ): Promise<number> {
    const agg = await tx.queueTicket.aggregate({
      where: { ticketPrefix: prefix, ticketDate },
      _max: { ticketNumber: true },
    });
    return (agg._max?.ticketNumber ?? 0) + 1;
  }

  // Chỉ cho phép `serve` với doctor đang có DoctorSchedule active, đúng khung giờ hiện tại — xem quyết định ở ServeQueueTicketDto / QueueTicketService.serve.
  private async assertDoctorOnActiveShift(doctorId: string): Promise<void> {
    const now = getHospitalWallClockNow();
    const today = toDateOnlyUTC(now);

    const schedules = await this.prisma.doctorSchedule.findMany({
      where: { doctorId, workDate: today, status: 'active' },
    });

    const isOnShift = schedules.some((schedule) => {
      const shiftStart = combineDateWithTimeOfDay(today, schedule.startTime);
      const shiftEnd = combineDateWithTimeOfDay(today, schedule.endTime);
      return now >= shiftStart && now <= shiftEnd;
    });

    if (!isOnShift) {
      throw new BadRequestException(
        'Bác sĩ không có ca làm việc (DoctorSchedule) đang active đúng khung giờ hiện tại',
      );
    }
  }

  async findById(ticketId: string) {
    const ticket = await this.prisma.queueTicket.findUnique({
      where: { ticketId },
      include: {
        appointment: {
          include: {
            patient: true,
            // Không include doctor.user: tránh lộ passwordHash/mfaSecret của bác sĩ ra HTTP
            doctor: true,
            slot: true,
          },
        },
      },
    });
    if (!ticket) {
      throw new NotFoundException('Không tìm thấy số thứ tự');
    }
    return ticket;
  }

  // GET /queue-tickets?date=&status= — màn hình hiển thị hàng đợi.
  async findMany(query: FindQueueTicketsQueryDto) {
    const where: Prisma.QueueTicketWhereInput = {
      status: query.status,
    };
    if (query.date) {
      where.ticketDate = toDateOnlyUTC(new Date(query.date));
    }

    const tickets = await this.prisma.queueTicket.findMany({
      where,
      include: {
        appointment: {
          include: {
            patient: true,
            // Không include doctor.user: tránh lộ passwordHash/mfaSecret của bác sĩ ra HTTP
            doctor: true,
            slot: true,
            encounter: {
              select: { encounterId: true, encounterCode: true },
            },
          },
        },
      },
    });

    // Sắp theo compareQueueTickets: FIFO theo giờ vào hàng, vé online được cộng bonus ưu tiên.
    return tickets.sort(compareQueueTickets);
  }

  /**
   * GET /queue-tickets/:id/assigned-nurse — tra cứu y tá triage đã được phân công cho số thứ tự.
   */
  async getAssignedNurse(ticketId: string) {
    const ticket = await this.prisma.queueTicket.findUnique({
      where: { ticketId },
      include: {
        appointment: {
          include: {
            patient: {
              select: { patientId: true, patientCode: true, fullName: true },
            },
            encounter: {
              include: {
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
              },
            },
          },
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Không tìm thấy số thứ tự');
    }

    const encounter = ticket.appointment?.encounter ?? null;
    const triageEntry = encounter?.triageQueueEntry ?? null;

    return {
      ticketId: ticket.ticketId,
      ticketLabel: this.ticketLabel(ticket),
      status: ticket.status,
      appointmentId: ticket.appointmentId,
      encounterId: encounter?.encounterId ?? null,
      encounterCode: encounter?.encounterCode ?? null,
      encounterStatus: encounter?.status ?? null,
      patient: ticket.appointment?.patient ?? null,
      triageAssignment: triageEntry
        ? {
            queueEntryId: triageEntry.queueEntryId,
            queueOrder: triageEntry.queueOrder,
            status: triageEntry.status,
            priority: triageEntry.priority,
            triageQueueDate: triageEntry.triageQueueDate,
            nurse: triageEntry.assignedNurseUser
              ? {
                  userId: triageEntry.assignedNurseUser.userId,
                  email: triageEntry.assignedNurseUser.email,
                  fullName: triageEntry.assignedNurseUser.profile?.fullName ?? null,
                }
              : null,
          }
        : null,
    };
  }

  /**
   * GET /queue-tickets/:id/assigned-doctor — tra cứu bác sĩ đã được phân công cho số thứ tự
   * (ưu tiên DoctorQueueEntry.doctor; fallback về bác sĩ đã gán trên Encounter/Appointment nếu chưa điều phối).
   */
  async getAssignedDoctor(ticketId: string) {
    const ticket = await this.prisma.queueTicket.findUnique({
      where: { ticketId },
      include: {
        appointment: {
          include: {
            patient: {
              select: { patientId: true, patientCode: true, fullName: true },
            },
            doctor: {
              select: { doctorId: true, doctorCode: true, fullName: true, title: true },
            },
            encounter: {
              include: {
                doctor: {
                  select: { doctorId: true, doctorCode: true, fullName: true, title: true },
                },
                doctorQueueEntry: {
                  include: {
                    doctor: {
                      select: { doctorId: true, doctorCode: true, fullName: true, title: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Không tìm thấy số thứ tự');
    }

    const appointment = ticket.appointment;
    const encounter = appointment?.encounter ?? null;
    const doctorEntry = encounter?.doctorQueueEntry ?? null;
    const fallbackDoctor = encounter?.doctor ?? appointment?.doctor ?? null;

    return {
      ticketId: ticket.ticketId,
      ticketLabel: this.ticketLabel(ticket),
      status: ticket.status,
      appointmentId: ticket.appointmentId,
      encounterId: encounter?.encounterId ?? null,
      encounterCode: encounter?.encounterCode ?? null,
      encounterStatus: encounter?.status ?? null,
      patient: appointment?.patient ?? null,
      doctorAssignment: doctorEntry
        ? {
            queueEntryId: doctorEntry.queueEntryId,
            queueOrder: doctorEntry.queueOrder,
            status: doctorEntry.status,
            priority: doctorEntry.priority,
            intakeChannel: doctorEntry.intakeChannel,
            doctorQueueDate: doctorEntry.doctorQueueDate,
            doctor: doctorEntry.doctor,
          }
        : fallbackDoctor
          ? {
              queueEntryId: null,
              queueOrder: null,
              status: null,
              priority: appointment?.priority ?? null,
              intakeChannel: appointment?.bookingChannel === 'walk_in' ? 'walk_in' : 'online',
              doctorQueueDate: null,
              doctor: fallbackDoctor,
            }
          : null,
    };
  }

  // PATCH /queue-tickets/:id/call — chỉ reception staff.
  // Chỉ được gọi số đang đứng ĐẦU hàng đợi WAITING trong ngày (theo compareQueueTickets),
  // không cho phép dequeue nhảy cóc số ở giữa hàng đợi.
  async call(ticketId: string, dto: CallQueueTicketDto) {
    const ticket = await this.findById(ticketId);
    if (ticket.status !== QueueTicketStatus.WAITING) {
      throw new BadRequestException(`Không thể gọi số đang ở trạng thái '${ticket.status}'`);
    }

    const ticketDateKey = ticket.ticketDate
      ? new Date(ticket.ticketDate).toISOString().slice(0, 10)
      : toDateOnlyUTC(getHospitalWallClockNow()).toISOString().slice(0, 10);

    const called = await this.prisma.$transaction(async (tx) => {
      // Serialize các quầy gọi số đồng thời trong cùng ngày để giữ chặt thứ tự FIFO
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`queue-call:${ticketDateKey}`}))`;

      const head = await this.findQueueHead(tx, ticket.ticketDate);
      if (head && head.ticketId !== ticketId) {
        throw new BadRequestException(
          `Hàng đợi hoạt động theo thứ tự ưu tiên: cần gọi số đầu hàng đợi (${this.ticketLabel(head)}) trước, không thể gọi nhảy cóc`,
        );
      }

      return this.markCalled(tx, ticketId, dto.counterNumber);
    });

    await this.emitQueueEvent(QUEUE_TICKET_EVENT.CALLED, called);
    await this.notifyPatientCalled(called, ticket.appointment?.patient ?? null);
    return called;
  }

  // [MỚI] Lấy vé đứng ĐẦU hàng đợi WAITING của 1 ngày theo compareQueueTickets. Chỉ select các cột dùng
  // để xếp thứ tự (không join appointment như trước) nên nhẹ hơn khi hàng dài; chọn min O(n), không sort cả mảng.
  private async findQueueHead(tx: Prisma.TransactionClient, ticketDate: Date) {
    const waiting = await tx.queueTicket.findMany({
      where: { ticketDate, status: QueueTicketStatus.WAITING },
      select: { ticketId: true, ticketPrefix: true, ticketNumber: true, issuedAt: true },
    });
    if (waiting.length === 0) return null;
    return waiting.reduce((best, t) => (compareQueueTickets(t, best) < 0 ? t : best));
  }

  // [MỚI] waiting -> called. Guard status=WAITING ngay trong where: 2 quầy gọi cùng lúc thì request đến sau bị P2025.
  private markCalled(tx: Prisma.TransactionClient, ticketId: string, counterNumber?: string) {
    return tx.queueTicket
      .update({
        where: { ticketId, status: QueueTicketStatus.WAITING },
        data: { status: QueueTicketStatus.CALLED, calledAt: new Date(), counterNumber },
      })
      .catch((error) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new BadRequestException('Số thứ tự này vừa được gọi bởi quầy khác');
        }
        throw error;
      });
  }

  // [MỚI] PATCH /queue-tickets/call-next — quầy bấm "Gọi số tiếp theo", server tự chọn vé đầu hàng.
  // Không cần FE biết ticketId nên không còn lỗi "nhảy cóc" khi 2 quầy cùng bấm vào 1 vé: quầy đến sau
  // (sau khi lấy được advisory lock) sẽ nhận vé kế tiếp thay vì bị từ chối.
  async callNext(dto: CallQueueTicketDto) {
    const ticketDate = toDateOnlyUTC(getHospitalWallClockNow());
    const ticketDateKey = ticketDate.toISOString().slice(0, 10);

    const called = await this.prisma.$transaction(async (tx) => {
      // Cùng lock key với call() để 2 đường gọi số không chạy song song
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`queue-call:${ticketDateKey}`}))`;

      const head = await this.findQueueHead(tx, ticketDate);
      if (!head) {
        throw new NotFoundException('Hàng đợi hiện không có số nào đang chờ');
      }
      return this.markCalled(tx, head.ticketId, dto.counterNumber);
    });

    await this.emitQueueEvent(QUEUE_TICKET_EVENT.CALLED, called);
    // Chỉ lấy đúng 2 cột cần để gửi thông báo, không đưa hồ sơ bệnh nhân vào response/log.
    const withPatient = await this.prisma.queueTicket.findUnique({
      where: { ticketId: called.ticketId },
      select: { appointment: { select: { patient: { select: { patientId: true, userId: true } } } } },
    });
    await this.notifyPatientCalled(called, withPatient?.appointment?.patient ?? null);
    return called;
  }

  /** Thông báo "đến lượt" (SE07 queue_called). Ticket at-hospital chưa gắn bệnh nhân thì bỏ qua. Best-effort. */
  private async notifyPatientCalled(
    ticket: QueueTicket,
    patient: { patientId: string; userId: string | null } | null,
  ): Promise<void> {
    if (!patient) return;
    try {
      const counter = ticket.counterNumber ? ` tại quầy ${ticket.counterNumber}` : '';
      await this.notificationService.enqueue({
        recipient: { patientId: patient.patientId, userId: patient.userId ?? undefined },
        notificationType: 'queue_called',
        referenceType: 'queue_ticket',
        referenceId: ticket.ticketId,
        title: 'Đến lượt của bạn',
        content: `Số thứ tự ${this.ticketLabel(ticket)} đã được gọi${counter}. Vui lòng đến quầy tiếp đón.`,
      });
    } catch {
      // không để lỗi thông báo làm hỏng việc gọi số
    }
  }

  // PATCH /queue-tickets/:id/done — kết thúc lượt gọi số (called -> done), tạo Appointment
  // walk_in nếu cần và lập invoice phí khám pending. Encounter chỉ được tạo sau khi invoice
  // examination fee đã paid qua API riêng.
  //
  // 2 nhánh:
  //  - ONLINE (ticket đã gắn appointment): như cũ.
  //  - AT-HOSPITAL (ticket bốc trước, appointmentId = null): lễ tân nhập thông tin bệnh nhân
  //    (patientId có sẵn HOẶC patient mới) -> tạo ngầm patient (nếu mới) + appointment walk_in, gắn vào
  //    ticket, rồi lập invoice phí khám pending.
  async done(ticketId: string, dto: ServeQueueTicketDto, currentUser: RequestUser) {
    const ticket = await this.findById(ticketId);
    if (ticket.status !== QueueTicketStatus.CALLED) {
      throw new BadRequestException(`Không thể chuyển sang khám khi đang ở trạng thái '${ticket.status}'`);
    }

    let appointment = ticket.appointment;
    if (!appointment && dto.appointmentId) {
      const existingAppt = await this.prisma.appointment.findUnique({
        where: { appointmentId: dto.appointmentId },
        include: {
          patient: true,
          // Không include doctor.user: tránh lộ passwordHash/mfaSecret của bác sĩ ra HTTP
          doctor: true,
          slot: true,
        },
      });
      if (!existingAppt) {
        throw new NotFoundException('Không tìm thấy lịch hẹn đã chọn');
      }
      appointment = existingAppt;
    }

    const isWalkIn = !appointment; // ticket at-hospital chưa gắn appointment

    if (isWalkIn) {
      // Nhánh at-hospital: bắt buộc có thông tin bệnh nhân để tạo appointment ngầm.
      if (!dto.patientId && !dto.patient) {
        throw new BadRequestException(
          'Cần cung cấp appointmentId (lịch hẹn online đã đặt) hoặc patientId / patient để tiếp nhận số thứ tự',
        );
      }
      if (dto.patientId && dto.patient) {
        throw new BadRequestException('Chỉ được cung cấp một trong patientId hoặc patient');
      }
    } else if (appointment && !appointment.patientId) {
      // Appointment ở case "matched nhưng chưa xác nhận" (guest booking) có patientId = null cho tới
      // khi lễ tân đối chiếu qua POST /appointment/sync-patient. Chặn sớm ở đây.
      throw new BadRequestException(
        'Lịch hẹn chưa xác nhận hồ sơ bệnh nhân, vui lòng đồng bộ (sync-patient) trước khi check-in',
      );
    }

    // Online đã chọn bác sĩ từ lúc đặt lịch -> LUÔN ƯU TIÊN doctorId trên appointment. Walk-in chưa có
    // appointment nên bắt buộc lễ tân cung cấp qua dto.doctorId.
    const doctorId = appointment?.doctorId ?? dto.doctorId;
    if (!doctorId) {
      throw new BadRequestException(
        'Lịch hẹn này chưa gán bác sĩ, cần cung cấp doctorId khi tiếp nhận',
      );
    }

    const doctor = await this.prisma.doctor.findUnique({ where: { doctorId } });
    if (!doctor) {
      throw new NotFoundException('Không tìm thấy bác sĩ');
    }

    // Bác sĩ bắt buộc đang có DoctorSchedule active đúng khung giờ hiện tại (Câu hỏi mở #1 Phase 5).
    await this.assertDoctorOnActiveShift(doctorId);

    // Sinh mã ngoài transaction (giống cách AppointmentService làm), chỉ cần cho nhánh walk-in.
    const appointmentCode = isWalkIn ? await this.generateAppointmentCode() : null;

    const result = await this.prisma.$transaction(async (tx) => {
      let currentAppointment: Appointment | null = appointment;

      if (!currentAppointment) {
        // [MỚI] Tạo ngầm patient (nếu là BN mới) + appointment walk_in trong cùng transaction với done.
        let patientId = dto.patientId;
        if (patientId) {
          const existing = await tx.patient.findUnique({ where: { patientId } });
          if (!existing) {
            throw new NotFoundException('Không tìm thấy hồ sơ bệnh nhân');
          }
        } else {
          // Walk-in mới: tạo hồ sơ status='draft'. Chỉ được chuyển sang 'main' khi lễ tân hoàn tất
          // đăng ký (identity/chief complaint/consent/thanh toán) — xem EncounterService.completeRegistration.
          patientId = (await this.patientService.createDraftPatientRecord(dto.patient!, tx)).patientId;
        }

        currentAppointment = await tx.appointment.create({
          data: {
            appointmentCode: appointmentCode!,
            bookingChannel: 'walk_in',
            status: AppointmentStatus.PENDING,
            patientId,
            doctorId,
            slotId: null,
            bookedByUserId: currentUser.userId,
            appointmentDate: toDateOnlyUTC(getHospitalWallClockNow()),
            appointmentTime: null,
            reasonForVisit: dto.reasonForVisit ?? dto.symptoms,
            priority: dto.priority,
          },
        });
      }

      if (dto.appointmentId) {
        // Hủy liên kết của vé cũ (nếu có) để tránh vi phạm unique constraint trên appointmentId
        await tx.queueTicket.updateMany({
          where: { appointmentId: currentAppointment.appointmentId, ticketId: { not: ticketId } },
          data: { appointmentId: null, status: QueueTicketStatus.CANCELLED },
        });
      }

      // called -> done: ticket hoàn tất vai trò hàng đợi/ưu tiên ngay tại đây, KHÔNG có trạng
      // thái trung gian "serving" nào cả. Guard status=CALLED ngay trong where để 2 lễ tân bấm done
      // cùng lúc thì request đến sau bị từ chối (P2025), không tạo trùng appointment/encounter.
      // appointmentId được gắn vào ticket ở đây (với walk-in là lần đầu tiên có giá trị).
      const updatedTicket = await tx.queueTicket
        .update({
          where: { ticketId, status: QueueTicketStatus.CALLED },
          data: { status: QueueTicketStatus.DONE, appointmentId: currentAppointment.appointmentId },
        })
        .catch((error) => {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
            throw new BadRequestException(
              "Số thứ tự vừa được tiếp nhận bởi thao tác khác (không còn ở trạng thái 'called')",
            );
          }
          throw error;
        });

      // Lưu mốc tiếp nhận để dùng khi tạo Encounter sau khi invoice được thanh toán.
      await tx.receptionCheckin.create({
        data: {
          appointmentId: currentAppointment.appointmentId,
          receptionStaffUserId: currentUser.userId,
          counterNumber: ticket.counterNumber,
        },
      });

      // pending -> confirmed. Appointment chỉ chuyển sang checked_in khi tạo Encounter sau thanh toán.
      let currentStatus = currentAppointment.status;
      for (const nextStatus of [AppointmentStatus.CONFIRMED]) {
        if (currentStatus === nextStatus) continue;
        if (!isValidAppointmentTransition(currentStatus, nextStatus)) {
          throw new BadRequestException(
            `Không thể chuyển Appointment từ '${currentStatus}' sang '${nextStatus}' theo transition map dùng chung`,
          );
        }
        currentStatus = nextStatus;
      }

      const updatedAppointment = await tx.appointment.update({
        where: { appointmentId: currentAppointment.appointmentId },
        data: { doctorId, status: AppointmentStatus.CONFIRMED },
      });

      return { queueTicket: updatedTicket, appointment: updatedAppointment };
    });

    let invoice: any = null;
    try {
      invoice = await this.invoiceService.generate({
        appointmentId: result.appointment.appointmentId,
      });
    } catch (error) {
      // Không làm hỏng việc tiếp nhận, nhưng PHẢI log để biết vì sao không lập được hoá đơn.
      this.logger.error(
        `Không lập được hoá đơn phí khám cho appointment ${result.appointment.appointmentId}: ${(error as Error)?.message}`,
      );
      invoice = await this.prisma.invoice.findFirst({
        where: { appointmentId: result.appointment.appointmentId, status: { not: 'cancelled' } },
        orderBy: { createdAt: 'desc' },
      });
    }

    await this.emitQueueEvent(QUEUE_TICKET_EVENT.DONE, result.queueTicket);
    return { ...result, invoice };
  }
}