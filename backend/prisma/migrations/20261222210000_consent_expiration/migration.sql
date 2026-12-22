ALTER TABLE "consents"
  ADD COLUMN "expires_at" TIMESTAMPTZ(6);

UPDATE "consents"
SET "expires_at" = "signed_at" + INTERVAL '6 months'
WHERE "expires_at" IS NULL;

ALTER TABLE "consents"
  ALTER COLUMN "expires_at" SET NOT NULL;

UPDATE "consents"
SET "status" = 'expired'
WHERE "status" = 'active'
  AND "expires_at" <= CURRENT_TIMESTAMP;

CREATE INDEX "consents_status_expires_at_idx" ON "consents"("status", "expires_at");
