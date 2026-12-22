import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from 'prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';
import {
  DoctorScheduleService,
  ResolvedScheduleInput,
} from '../../modules/patient-flow/doctor-schedule/doctor-schedule.service';
import { getHospitalWallClockNow } from '../utils/hospital-clock.util';
import {
  DEFAULT_MAX_PATIENTS_PER_SLOT,
  DEFAULT_SLOT_DURATION_MINS,
  ScheduleSession,
  SESSION_DEFAULTS,
  timeOfDay,
} from '../constants/schedule-session.constants';

const LOCK_TTL_SECONDS = 5 * 60;

// 3 kiểu ca/ngày: mỗi bác sĩ chỉ làm 2 trong 3 ca. Hai kiểu KHÁC NHAU luôn phủ đủ cả 3 ca
// (sáng+chiều và chiều+tối phủ sáng/chiều/tối; sáng+chiều và sáng+tối cũng vậy...).
export const SHIFT_PATTERNS: readonly (readonly ScheduleSession[])[] = [
  [ScheduleSession.MORNING, ScheduleSession.AFTERNOON],
  [ScheduleSession.AFTERNOON, ScheduleSession.EVENING],
  [ScheduleSession.MORNING, ScheduleSession.EVENING],
];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Các ca làm của bác sĩ thứ `doctorIndex` (đã sắp theo doctorCode) vào ngày `workDate`.
 * Kiểu = (doctorIndex + số ngày tính từ epoch của workDate) mod 3, tính theo ngày UTC của workDate
 * nên kết quả xác định và chạy lại không đổi. Bác sĩ liền kề (index i và i+1) luôn khác kiểu nhau,
 * nên có ít nhất 2 bác sĩ là mỗi ca mỗi ngày đều có người.
 */
export function getDoctorSessionsForDay(doctorIndex: number, workDate: Date): ScheduleSession[] {
  const epochDay = Math.floor(
    Date.UTC(workDate.getUTCFullYear(), workDate.getUTCMonth(), workDate.getUTCDate()) / MS_PER_DAY,
  );
  const patternIndex = (((doctorIndex + epochDay) % SHIFT_PATTERNS.length) + SHIFT_PATTERNS.length) % SHIFT_PATTERNS.length;
  return [...SHIFT_PATTERNS[patternIndex]];
}

/**
 * Chạy định kỳ mỗi ngày 01:00 -> sinh DoctorSchedule + AppointmentSlot cho tuần hiện tại và tuần kế tiếp
 * (thứ 2 -> Chủ nhật, đủ 7 ngày) cho tất cả bác sĩ đang active.
 *
 * Bệnh viện Tâm Anh khám ngoại trú đủ 7 ngày/tuần (không nghỉ Chủ nhật) — đã xác nhận qua tra cứu
 * thực tế thời gian khám ngoại trú công bố của bệnh viện, nên KHÔNG loại Chủ nhật khỏi lịch sinh.
 *
 * Mỗi bác sĩ chỉ làm 2 ca/ngày theo xoay ca (xem getDoctorSessionsForDay). Giả định tạm thời (CHƯA có
 * model "lịch làm việc định kỳ theo bác sĩ" trong schema hiện tại): mọi bác sĩ active đều tham gia xoay ca,
 * đủ 7 ngày/tuần. Thêm/bớt bác sĩ chỉ đổi kiểu của các ngày CHƯA sinh lịch (ngày đã sinh được giữ nguyên).
 */
@Injectable()
export class WeeklyScheduleGenCron implements OnApplicationBootstrap {
  private readonly logger = new Logger(WeeklyScheduleGenCron.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly doctorScheduleService: DoctorScheduleService,
  ) { }

  // Chạy bù khi server khởi động lại hoặc thức dậy sau khi ngủ đông mà không chặn việc bind port
  onApplicationBootstrap() {
    this.ensureSchedules().catch((err) =>
      this.logger.error('Lỗi khi chạy bù sinh lịch bác sĩ lúc khởi động', err),
    );
  }

  // Chạy mỗi ngày lúc 01:00 sáng theo giờ Việt Nam; run() đã idempotent nên chạy lại không tạo trùng
  @Cron('0 1 * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async handleCron() {
    await this.ensureSchedules();
  }

  // Đảm bảo cả tuần hiện tại và tuần kế tiếp đều đã được sinh lịch đầy đủ
  private async ensureSchedules() {
    await this.triggerWeeklyGeneration(getCurrentWeekMonday(new Date()));
    await this.triggerWeeklyGeneration();
  }

  // Trigger dùng chung cho cron định kỳ và endpoint manual.
  async triggerWeeklyGeneration(weekMonday?: Date) {
    const targetWeekMonday = weekMonday ?? getNextWeekMonday(new Date());
    const lockKey = `weekly-schedule-gen:${formatIsoDate(targetWeekMonday)}`;

    const token = await this.redisService.acquireLock(lockKey, LOCK_TTL_SECONDS);
    if (!token) {
      this.logger.log(`Bỏ qua chạy cron: instance khác đang giữ lock "${lockKey}"`);
      return {
        created: 0,
        skipped: 0,
        lockAcquired: false,
        weekMonday: formatIsoDate(targetWeekMonday),
      };
    }

    try {
      const result = await this.run(targetWeekMonday);
      return {
        ...result,
        lockAcquired: true,
        weekMonday: formatIsoDate(targetWeekMonday),
      };
    } finally {
      await this.redisService.releaseLock(lockKey, token);
    }
  }

  async run(weekMonday: Date) {
    // Sắp theo doctorCode để thứ tự xoay ca ổn định giữa các lần chạy.
    const doctors = await this.prisma.doctor.findMany({
      where: { isActive: true },
      orderBy: { doctorCode: 'asc' },
    });

    if (doctors.length < 2) {
      this.logger.warn(
        `Chỉ có ${doctors.length} bác sĩ active: cần ít nhất 2 bác sĩ để mỗi ca mỗi ngày đều có người trực`,
      );
    }

    let created = 0;
    let skipped = 0;
    // "Hôm nay" theo giờ bệnh viện (không dùng giờ UTC của server)
    const todayHospital = startOfUtcDay(getHospitalWallClockNow());

    for (const [doctorIndex, doctor] of doctors.entries()) {
      for (let dayOffset = 0; dayOffset < 7; dayOffset += 1) {
        // thứ 2 (offset 0) -> Chủ nhật (offset 6), đủ 7 ngày (bệnh viện khám ngoại trú cả tuần)
        const workDate = addDays(weekMonday, dayOffset);
        // Bỏ qua các ngày đã qua khi chạy bù cho tuần hiện tại
        if (workDate < todayHospital) continue;

        // Bác sĩ đã có lịch chưa huỷ trong ngày này thì giữ nguyên, không thêm ca (kể cả khi ngày đó
        // đã được sinh theo kiểu xoay ca khác trước khi số bác sĩ thay đổi).
        // eslint-disable-next-line no-await-in-loop
        const existingToday = await this.prisma.doctorSchedule.findFirst({
          where: { doctorId: doctor.doctorId, workDate, status: { not: 'cancelled' } },
          select: { scheduleId: true },
        });
        if (existingToday) {
          skipped += 1;
          continue;
        }

        for (const session of getDoctorSessionsForDay(doctorIndex, workDate)) {
          const sessionDefault = SESSION_DEFAULTS[session];
          const input: ResolvedScheduleInput = {
            doctorId: doctor.doctorId,
            workDate,
            session,
            startTime: timeOfDay(sessionDefault.startTime),
            endTime: timeOfDay(sessionDefault.endTime),
            slotDurationMins: DEFAULT_SLOT_DURATION_MINS,
            maxPatientsPerSlot: DEFAULT_MAX_PATIENTS_PER_SLOT,
          };

          // Service sẽ chia khoảng session thành các slot 120 phút, mỗi slot tối đa 10 bệnh nhân.
          // Race giữa nhiều instance được createScheduleAndSlots bắt qua unique (doctorId, workDate, session).

          // eslint-disable-next-line no-await-in-loop
          const result = await this.doctorScheduleService.createScheduleAndSlots(input);
          if (result) {
            created += 1;
          } else {
            skipped += 1;
          }
        }
      }
    }

    this.logger.log(
      `Weekly schedule gen cho tuần ${formatIsoDate(weekMonday)}: tạo mới ${created}, bỏ qua (đã có lịch) ${skipped}`,
    );
    return { created, skipped };
  }
}

function getNextWeekMonday(from: Date): Date {
  const day = from.getUTCDay(); // 0 = CN, 1 = Thứ 2, ...
  const daysUntilNextMonday = ((8 - day) % 7) || 7;
  return addDays(startOfUtcDay(from), daysUntilNextMonday);
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function formatIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// Tính ngày Thứ 2 của tuần hiện tại theo UTC
function getCurrentWeekMonday(from: Date): Date {
  const daysSinceMonday = (from.getUTCDay() + 6) % 7;
  return addDays(startOfUtcDay(from), -daysSinceMonday);
}