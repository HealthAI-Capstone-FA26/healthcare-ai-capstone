-- Hoàn tất khám lâm sàng (draft -> completed) và xác nhận chẩn đoán ban đầu.
ALTER TABLE "clinical_examinations"
  ADD COLUMN IF NOT EXISTS "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMP(3);

ALTER TABLE "diagnoses"
  ADD COLUMN IF NOT EXISTS "confirmed_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "confirmed_by_doctor_id" CHAR(36);
