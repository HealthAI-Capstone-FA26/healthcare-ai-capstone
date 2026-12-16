ALTER TABLE "clinical_examinations"
  ADD COLUMN IF NOT EXISTS "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMP(3);
