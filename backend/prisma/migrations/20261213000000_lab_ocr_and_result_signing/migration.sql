-- Vòng đời Complete -> Sign cho kết quả cận lâm sàng + bảng lưu vết OCR phiếu xét nghiệm máu.
ALTER TABLE "diagnostic_results"
  ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "completed_by_user_id" CHAR(36),
  ADD COLUMN IF NOT EXISTS "signed_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "signed_by_user_id" CHAR(36),
  ADD COLUMN IF NOT EXISTS "signature_hash" VARCHAR(64);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'diagnostic_results_completed_by_user_id_fkey') THEN
    ALTER TABLE "diagnostic_results"
      ADD CONSTRAINT "diagnostic_results_completed_by_user_id_fkey" FOREIGN KEY ("completed_by_user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'diagnostic_results_signed_by_user_id_fkey') THEN
    ALTER TABLE "diagnostic_results"
      ADD CONSTRAINT "diagnostic_results_signed_by_user_id_fkey" FOREIGN KEY ("signed_by_user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "diagnostic_results_signed_at_idx" ON "diagnostic_results"("signed_at");

-- Kết quả ĐÃ 'completed' trước khi có tính năng ký: coi như đã chốt (backfill) để không bị khoá encounter.
-- PHẢI đặt cả signed_at/signed_by: bác sĩ/EMR/PDF chỉ nhìn thấy kết quả có signed_at, và reviewResult chỉ duyệt kết quả đã ký.
-- signature_hash để NULL = bản cũ chưa từng được ký bằng mật khẩu (GET /signature trả signed:false).
UPDATE "diagnostic_results" r
SET "completed_at" = COALESCE(t."completed_at", r."updated_at"),
    "completed_by_user_id" = r."entered_by_user_id",
    "signed_at" = COALESCE(t."completed_at", r."updated_at"),
    "signed_by_user_id" = r."entered_by_user_id"
FROM "diagnostic_tasks" t
WHERE t."task_id" = r."task_id" AND t."status" = 'completed' AND r."completed_at" IS NULL AND r."signed_at" IS NULL;

CREATE TABLE IF NOT EXISTS "lab_ocr_scans" (
  "scan_id" CHAR(36) NOT NULL,
  "task_id" CHAR(36) NOT NULL,
  "uploaded_by_user_id" CHAR(36) NOT NULL,
  "image_object_name" VARCHAR(255) NOT NULL,
  "image_sha256" VARCHAR(64) NOT NULL,
  "status" VARCHAR(20) NOT NULL,
  "reject_reason" VARCHAR(255),
  "avg_confidence" DECIMAL(5,2),
  "raw_text" TEXT,
  "extracted" JSONB,
  "issues" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "lab_ocr_scans_pkey" PRIMARY KEY ("scan_id"),
  CONSTRAINT "lab_ocr_scans_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "diagnostic_tasks"("task_id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "lab_ocr_scans_uploaded_by_user_id_fkey" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "lab_ocr_scans_task_id_created_at_idx" ON "lab_ocr_scans"("task_id", "created_at");