ALTER TABLE "prescriptions"
  ADD COLUMN IF NOT EXISTS "signature_hash" VARCHAR(64);
