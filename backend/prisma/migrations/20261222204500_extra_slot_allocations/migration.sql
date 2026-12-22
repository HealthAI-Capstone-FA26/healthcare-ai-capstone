-- Phân bổ chỗ extra walk-in theo từng khung giờ trong ngày và cho phép khoá/mở từng khung đã cấp.
CREATE TABLE "extra_slot_allocations" (
  "allocation_id" CHAR(36) NOT NULL,
  "work_date" DATE NOT NULL,
  "slot_start_time" TIMESTAMP(3) NOT NULL,
  "allocated_count" INTEGER NOT NULL DEFAULT 0,
  "is_locked" BOOLEAN NOT NULL DEFAULT false,
  "updated_by" CHAR(36),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "extra_slot_allocations_pkey" PRIMARY KEY ("allocation_id")
);

CREATE UNIQUE INDEX "extra_slot_allocations_work_date_slot_start_time_key"
  ON "extra_slot_allocations"("work_date", "slot_start_time");

CREATE INDEX "extra_slot_allocations_work_date_idx"
  ON "extra_slot_allocations"("work_date");
