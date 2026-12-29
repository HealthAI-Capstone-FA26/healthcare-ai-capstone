// Đúng comment field `status` của model DoctorQueueEntry (prisma/schema.prisma): copy pattern
// TriageQueueStatus (triage-queue.constants.ts).
export enum DoctorQueueStatus {
  WAITING = 'waiting',
  CALLED = 'called',
  IN_PROGRESS = 'in_progress',
  PAUSED = 'paused', // bác sĩ tạm dừng khám để nhận ca khác; Encounter vẫn 'in_progress'
  DONE = 'done',
  SKIPPED = 'skipped',
  CANCELLED = 'cancelled',
}

// Các trạng thái được tính là "đang giữ tải" của bác sĩ khi cân bằng hàng đợi — done/skipped/cancelled
// không tính vì bác sĩ đã rảnh tay với ca đó (giống ACTIVE_TRIAGE_STATUSES ở TriageQueueService).
export const ACTIVE_DOCTOR_QUEUE_STATUSES: string[] = [
  DoctorQueueStatus.WAITING,
  DoctorQueueStatus.CALLED,
  DoctorQueueStatus.IN_PROGRESS,
  DoctorQueueStatus.PAUSED,
];

// Key advisory lock chung cho MỌI nơi sinh queueOrder của hàng đợi bác sĩ trong 1 ngày (schema v2: chỉ 1 chuyên khoa).
// Module 6 (gọi số/route bác sĩ) khi được viết PHẢI dùng đúng hàm này để không đụng unique
// [doctorId, doctorQueueDate, queueOrder].
export function doctorQueueLockKey(doctorQueueDate: Date): string {
  return `doctor-queue:${doctorQueueDate.toISOString().slice(0, 10)}`;
}
