-- Lần quét OCR dùng chung cho phiếu xét nghiệm máu và ảnh X-quang ngực.
ALTER TABLE "lab_ocr_scans" ADD COLUMN IF NOT EXISTS "scan_kind" VARCHAR(20) NOT NULL DEFAULT 'blood_sheet';
CREATE INDEX IF NOT EXISTS "lab_ocr_scans_image_sha256_idx" ON "lab_ocr_scans"("image_sha256");
