-- Remove ICD-10 metadata flags that are not consumed by the application.
DROP INDEX IF EXISTS "icd10_codes_is_cardiology_is_active_idx";

ALTER TABLE "icd10_codes"
  DROP COLUMN IF EXISTS "is_cardiology",
  DROP COLUMN IF EXISTS "is_curable";
