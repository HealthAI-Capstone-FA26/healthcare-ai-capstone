import {
  DEFAULT_MAX_PATIENTS_PER_SLOT,
  DEFAULT_SLOT_DURATION_MINS,
  ScheduleSession,
  SESSION_DEFAULTS,
  getDaySlotWindows,
} from '../../../../src/common/constants/schedule-session.constants';
import { WeeklyScheduleGenCron, getDoctorSessionsForDay } from '../../../../src/common/cron/weekly-schedule-gen.cron';
import { AppointmentSlotService } from '../../../../src/modules/patient-flow/appointment-slot/appointment-slot.service';

// Cron import PrismaService/RedisService bằng alias tuyệt đối ('prisma/...', 'src/...') mà Jest không resolve; spec chỉ cần chúng làm token DI.
jest.mock('prisma/prisma.service', () => ({ PrismaService: class {} }), { virtual: true });
jest.mock('src/redis/redis.service', () => ({ RedisService: class {} }), { virtual: true });

const ALL_SESSIONS = [ScheduleSession.MORNING, ScheduleSession.AFTERNOON, ScheduleSession.EVENING];
const MONDAY = new Date('2026-12-14T00:00:00.000Z');
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

const ORIGINAL_CLOCK_OVERRIDE = process.env.HOSPITAL_CLOCK_OVERRIDE;
beforeEach(() => {
  delete process.env.HOSPITAL_CLOCK_OVERRIDE;
});
afterEach(() => {
  if (ORIGINAL_CLOCK_OVERRIDE === undefined) {
    delete process.env.HOSPITAL_CLOCK_OVERRIDE;
  } else {
    process.env.HOSPITAL_CLOCK_OVERRIDE = ORIGINAL_CLOCK_OVERRIDE;
  }
});

describe('Lưới ca/slot mới (schedule-session.constants)', () => {
  it('3 ca 4 giờ liên tiếp: sáng 07:30–11:30, chiều 11:30–15:30, tối 15:30–19:30', () => {
    expect(SESSION_DEFAULTS[ScheduleSession.MORNING]).toEqual({ startTime: '07:30', endTime: '11:30' });
    expect(SESSION_DEFAULTS[ScheduleSession.AFTERNOON]).toEqual({ startTime: '11:30', endTime: '15:30' });
    expect(SESSION_DEFAULTS[ScheduleSession.EVENING]).toEqual({ startTime: '15:30', endTime: '19:30' });
    expect(DEFAULT_SLOT_DURATION_MINS).toBe(120);
    expect(DEFAULT_MAX_PATIENTS_PER_SLOT).toBe(10);
  });

  it('getDaySlotWindows trả đúng 6 khung giờ liên tiếp trong ngày', () => {
    expect(getDaySlotWindows().map((w) => `${w.startTime}-${w.endTime}`)).toEqual([
      '07:30-09:30', '09:30-11:30', '11:30-13:30', '13:30-15:30', '15:30-17:30', '17:30-19:30',
    ]);
    expect(getDaySlotWindows().map((w) => w.session)).toEqual([
      'morning', 'morning', 'afternoon', 'afternoon', 'evening', 'evening',
    ]);
  });
});

describe('getDoctorSessionsForDay (xoay ca)', () => {
  it('mỗi bác sĩ làm đúng 2 ca/ngày, thuộc 3 kiểu [sáng,chiều] [chiều,tối] [sáng,tối]', () => {
    const kinds = new Set<string>();
    for (let i = 0; i < 6; i += 1) {
      for (let d = 0; d < 7; d += 1) {
        const sessions = getDoctorSessionsForDay(i, addDays(MONDAY, d));
        expect(sessions).toHaveLength(2);
        kinds.add(sessions.join('+'));
      }
    }
    expect([...kinds].sort()).toEqual(['afternoon+evening', 'morning+afternoon', 'morning+evening']);
  });

  it.each([2, 3, 4])('với %i bác sĩ: cả 7 ngày, ca nào ngày nào cũng có ít nhất 1 người', (doctorCount) => {
    for (let d = 0; d < 7; d += 1) {
      const covered = new Set<string>();
      for (let i = 0; i < doctorCount; i += 1) {
        getDoctorSessionsForDay(i, addDays(MONDAY, d)).forEach((s) => covered.add(s));
      }
      expect([...covered].sort()).toEqual([...ALL_SESSIONS].sort());
    }
  });

  it('xác định: gọi lại cùng (bác sĩ, ngày) cho cùng kết quả, và kiểu quay vòng theo ngày', () => {
    expect(getDoctorSessionsForDay(1, MONDAY)).toEqual(getDoctorSessionsForDay(1, MONDAY));
    // Giờ trong ngày của workDate không ảnh hưởng (tính theo ngày UTC)
    expect(getDoctorSessionsForDay(1, new Date('2026-12-14T17:59:59.000Z'))).toEqual(getDoctorSessionsForDay(1, MONDAY));
    // Hôm sau đổi sang kiểu kế tiếp
    expect(getDoctorSessionsForDay(1, addDays(MONDAY, 1))).not.toEqual(getDoctorSessionsForDay(1, MONDAY));
    expect(getDoctorSessionsForDay(1, addDays(MONDAY, 3))).toEqual(getDoctorSessionsForDay(1, MONDAY));
  });
});

describe('WeeklyScheduleGenCron.run', () => {
  let schedules: any[];
  let prisma: any;
  let scheduleService: any;
  let doctors: any[];
  let cron: WeeklyScheduleGenCron;

  const build = () => {
    schedules = [];
    prisma = {
      doctor: { findMany: jest.fn(async () => doctors) },
      doctorSchedule: {
        findFirst: jest.fn(async ({ where }: any) =>
          schedules.find(
            (s) => s.doctorId === where.doctorId && s.workDate.getTime() === where.workDate.getTime() && s.status !== 'cancelled',
          ) ?? null,
        ),
      },
    };
    scheduleService = {
      createScheduleAndSlots: jest.fn(async (input: any) => {
        const dup = schedules.find(
          (s) => s.doctorId === input.doctorId && s.workDate.getTime() === input.workDate.getTime() && s.session === input.session,
        );
        if (dup) return null; // unique (doctorId, workDate, session)
        schedules.push({ ...input, status: 'active' });
        return { schedule: input, slotCount: 2 };
      }),
    };
    cron = new WeeklyScheduleGenCron(prisma, {} as any, scheduleService);
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-13T10:00:00.000Z') }); // trước tuần cần sinh
    doctors = ['BS01', 'BS02', 'BS03'].map((c, i) => ({ doctorId: `doc-${i + 1}`, doctorCode: c }));
    build();
  });
  afterEach(() => jest.useRealTimers());

  it('sắp bác sĩ theo doctorCode, mỗi bác sĩ 2 ca/ngày x 7 ngày, ca nào ngày nào cũng có người', async () => {
    const res = await cron.run(MONDAY);

    expect(prisma.doctor.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { doctorCode: 'asc' } }));
    expect(res.created).toBe(3 * 7 * 2);
    for (let d = 0; d < 7; d += 1) {
      const day = addDays(MONDAY, d).getTime();
      const sessionsOfDay = schedules.filter((s) => s.workDate.getTime() === day);
      expect(new Set(sessionsOfDay.map((s) => s.session)).size).toBe(3);
      for (const doctor of doctors) {
        expect(sessionsOfDay.filter((s) => s.doctorId === doctor.doctorId)).toHaveLength(2);
      }
    }
    // Giờ ca và cấu hình slot mới
    const morning = schedules.find((s) => s.session === 'morning');
    expect(morning).toMatchObject({ slotDurationMins: 120, maxPatientsPerSlot: 10 });
  });

  it('chạy lại không đổi gì: không tạo thêm, kết quả xác định', async () => {
    await cron.run(MONDAY);
    const snapshot = JSON.stringify(schedules);

    const second = await cron.run(MONDAY);

    expect(second.created).toBe(0);
    expect(JSON.stringify(schedules)).toBe(snapshot);
  });

  it('bác sĩ đã có lịch chưa huỷ trong ngày thì không thêm ca thứ 3 (kể cả khi kiểu xoay đã đổi)', async () => {
    // BS đã có 1 ca (kiểu cũ) vào thứ 2
    schedules.push({ doctorId: 'doc-1', workDate: MONDAY, session: ScheduleSession.EVENING, status: 'active' });

    await cron.run(MONDAY);

    expect(schedules.filter((s) => s.doctorId === 'doc-1' && s.workDate.getTime() === MONDAY.getTime())).toHaveLength(1);
  });

  it('thêm bác sĩ chỉ ảnh hưởng ngày chưa sinh lịch: ngày đã sinh giữ nguyên', async () => {
    await cron.run(MONDAY);
    const before = JSON.stringify(schedules);

    doctors = [{ doctorId: 'doc-0', doctorCode: 'BS00' }, ...doctors]; // BS00 xếp đầu làm lệch index của mọi người
    await cron.run(MONDAY);

    const kept = schedules.filter((s) => s.doctorId !== 'doc-0');
    expect(JSON.stringify(kept)).toBe(before);
    expect(schedules.filter((s) => s.doctorId === 'doc-0')).toHaveLength(7 * 2);
  });

  it('bỏ qua các ngày đã qua (theo giờ bệnh viện) khi chạy bù tuần hiện tại', async () => {
    jest.setSystemTime(new Date('2026-12-16T10:00:00.000Z')); // 17:00 thứ 4 giờ VN

    await cron.run(MONDAY);

    expect(Math.min(...schedules.map((s) => s.workDate.getTime()))).toBe(addDays(MONDAY, 2).getTime());
  });

  it('dưới 2 bác sĩ active -> logger.warn, vẫn sinh lịch cho bác sĩ đang có', async () => {
    doctors = [doctors[0]];
    const warn = jest.spyOn((cron as any).logger, 'warn').mockImplementation(() => undefined);

    const res = await cron.run(MONDAY);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ít nhất 2 bác sĩ'));
    expect(res.created).toBe(7 * 2);
  });
});

describe('AppointmentSlotService.findFreeSlotsByDoctorAndDate — ẩn slot đã đóng đặt', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('chỉ lấy slot bắt đầu cách giờ bệnh viện ít nhất 60 phút (mốc đúng 60 phút vẫn hiện)', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-14T03:00:00.000Z') }); // 10:00 giờ bệnh viện
    const prisma: any = { appointmentSlot: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new AppointmentSlotService(prisma);

    await service.findFreeSlotsByDoctorAndDate('doc-1', '2026-12-14');

    const where = prisma.appointmentSlot.findMany.mock.calls[0][0].where;
    // 10:00 + 60 phút = 11:00 (giờ bệnh viện "UTC giả")
    expect(where.slotStartTime.gte).toEqual(new Date('2026-12-14T11:00:00.000Z'));
  });

  it('ngày tương lai: mốc chặn dưới là đầu ngày (không cắt slot nào)', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-14T03:00:00.000Z') });
    const prisma: any = { appointmentSlot: { findMany: jest.fn().mockResolvedValue([]) } };

    await new AppointmentSlotService(prisma).findFreeSlotsByDoctorAndDate('doc-1', '2026-12-20');

    expect(prisma.appointmentSlot.findMany.mock.calls[0][0].where.slotStartTime.gte).toEqual(new Date('2026-12-20T00:00:00.000Z'));
  });
});
