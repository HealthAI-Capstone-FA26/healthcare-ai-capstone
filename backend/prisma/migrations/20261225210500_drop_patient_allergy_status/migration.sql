-- DropIndex
DROP INDEX IF EXISTS "patient_allergies_patient_id_status_idx";

-- AlterTable
ALTER TABLE "patient_allergies" DROP COLUMN IF EXISTS "status";

-- CreateIndex
CREATE INDEX IF NOT EXISTS "patient_allergies_patient_id_recorded_at_idx" ON "patient_allergies"("patient_id", "recorded_at");
