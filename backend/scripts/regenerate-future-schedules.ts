/**
 * Sinh lại lịch làm việc TƯƠNG LAI theo lưới ca/slot mới (3 ca 4 giờ, slot 120 phút, sức chứa 10, xoay ca 2/3 ca mỗi ngày).
 *
 * Mặc định chỉ IN RA những gì sẽ làm (--dry-run), không ghi gì vào DB. Chạy ở thư mục gốc backend (cùng .env với app):
 *
 *   # Xem trước (an toàn):
 *   npx ts-node --transpile-only scripts/regenerate-future-schedules.ts
 *
 *   # Thực hiện thật:
 *   npx ts-node --transpile-only scripts/regenerate-future-schedules.ts --apply
 *
 * Phạm vi: DoctorSchedule có workDate SAU hôm nay theo giờ bệnh viện (lịch hôm nay và quá khứ giữ nguyên).
 *  - Lịch KHÔNG có appointment nào tham chiếu tới slot của nó (kể cả appointment đã huỷ) -> xoá hẳn, slot xoá theo cascade.
 *    KHÔNG đánh dấu 'cancelled' rồi sinh lại, vì unique (doctorId, workDate, session) sẽ chặn bản mới.
 *  - Lịch đã có appointment -> để nguyên, in ra danh sách để xử lý tay.
 *  - Sau khi xoá, gọi lại logic sinh lịch của WeeklyScheduleGenCron cho tuần hiện tại và tuần kế tiếp.
 * Chạy lại nhiều lần an toàn: lần sau không còn lịch nào để xoá và bước sinh lịch bỏ qua ngày đã có lịch.
 *
 * Script chỉ đọc DATABASE_URL; nó dùng Redis giả (không khoá) vì chạy tay một lần, tránh phụ thuộc Redis.
 * Không chạy lên DB demo đang dùng nếu chưa sao lưu.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require('module');

// Một số file trong src import bằng đường dẫn tuyệt đối kiểu 'prisma/prisma.service', 'src/redis/redis.service';
// ts-node không tự resolve được (Node đọc nhầm package `prisma`), nên ánh xạ thủ công về đúng file trong repo.
const ROOT = path.resolve(__dirname, '..');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request: string, ...rest: unknown[]) {
  if (request === 'prisma/prisma.service') return originalResolve.call(this, path.join(ROOT, 'prisma/prisma.service'), ...rest);
  if (request.startsWith('src/')) return originalResolve.call(this, path.join(ROOT, request), ...rest);
  return originalResolve.call(this, request, ...rest);
};

/* eslint-disable @typescript-eslint/no-require-imports */
const { AppointmentSlotService } = require('../src/modules/patient-flow/appointment-slot/appointment-slot.service');
const { DoctorScheduleService } = require('../src/modules/patient-flow/doctor-schedule/doctor-schedule.service');
const { WeeklyScheduleGenCron } = require('../src/common/cron/weekly-schedule-gen.cron');
const { getHospitalWallClockNow } = require('../src/common/utils/hospital-clock.util');
/* eslint-enable @typescript-eslint/no-require-imports */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function mondayOf(date: Date): Date {
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  return new Date(startOfUtcDay(date).getTime() - daysSinceMonday * MS_PER_DAY);
}

async function main() {
  const apply = process.argv.includes('--apply');
  if (!process.env.DATABASE_URL) throw new Error('Thiếu DATABASE_URL trong .env');

  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter });

  try {
    const today = startOfUtcDay(getHospitalWallClockNow());
    console.log(`[${apply ? 'APPLY' : 'DRY-RUN'}] Hôm nay (giờ bệnh viện): ${isoDate(today)}; chỉ xử lý lịch có workDate > hôm nay`);

    const futureSchedules = await prisma.doctorSchedule.findMany({
      where: { workDate: { gt: today } },
      include: {
        doctor: { select: { doctorCode: true, fullName: true } },
        appointmentSlots: { select: { slotId: true } },
      },
      orderBy: [{ workDate: 'asc' }, { session: 'asc' }],
    });

    const deletable: typeof futureSchedules = [];
    const keptWithAppointments: Array<{ schedule: (typeof futureSchedules)[number]; appointmentCount: number }> = [];

    for (const schedule of futureSchedules) {
      const slotIds = schedule.appointmentSlots.map((s) => s.slotId);
      const appointmentCount = slotIds.length
        ? await prisma.appointment.count({ where: { slotId: { in: slotIds } } })
        : 0;
      if (appointmentCount === 0) deletable.push(schedule);
      else keptWithAppointments.push({ schedule, appointmentCount });
    }

    console.log(`Tổng lịch tương lai: ${futureSchedules.length}`);
    console.log(`  - Sẽ xoá (không có appointment): ${deletable.length}`);
    console.log(`  - Giữ nguyên (đã có appointment, cần xử lý tay): ${keptWithAppointments.length}`);

    if (keptWithAppointments.length > 0) {
      console.log('\nDanh sách lịch GIỮ NGUYÊN để xử lý tay:');
      for (const { schedule, appointmentCount } of keptWithAppointments) {
        console.log(
          `  ${isoDate(schedule.workDate)} ${schedule.session.padEnd(9)} ${schedule.doctor.doctorCode} ` +
            `(${schedule.doctor.fullName}) scheduleId=${schedule.scheduleId} status=${schedule.status} appointments=${appointmentCount}`,
        );
      }
    }

    if (!apply) {
      console.log('\nDry-run: chưa ghi gì. Thêm --apply để xoá các lịch trên và sinh lại.');
      return;
    }

    if (deletable.length > 0) {
      const result = await prisma.doctorSchedule.deleteMany({
        where: { scheduleId: { in: deletable.map((s) => s.scheduleId) } },
      });
      console.log(`\nĐã xoá ${result.count} lịch (slot xoá theo cascade).`);
    }

    // Sinh lại bằng đúng logic của cron (xoay ca). Redis giả: chạy tay một lần, không cần khoá.
    const fakeRedis = { acquireLock: async () => 'local', releaseLock: async () => undefined } as any;
    const slotService = new AppointmentSlotService(prisma as any);
    const scheduleService = new DoctorScheduleService(prisma as any, slotService);
    const cron = new WeeklyScheduleGenCron(prisma as any, fakeRedis, scheduleService);

    const thisMonday = mondayOf(getHospitalWallClockNow());
    const nextMonday = new Date(thisMonday.getTime() + 7 * MS_PER_DAY);
    for (const monday of [thisMonday, nextMonday]) {
      const generated = await cron.run(monday);
      console.log(`Tuần ${isoDate(monday)}: tạo mới ${generated.created}, bỏ qua ${generated.skipped}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
