-- Chỗ extra cho bệnh nhân walk-in: cấu hình admin + đánh dấu vé dùng chỗ extra.
ALTER TABLE "security_settings"
  ADD COLUMN "extra_slot_capacity" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "extra_slot_block" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "queue_tickets"
  ADD COLUMN "is_extra_slot" BOOLEAN NOT NULL DEFAULT false;
