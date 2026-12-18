ALTER TABLE "vital_sign_sessions"
  ADD COLUMN IF NOT EXISTS "is_locked" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "confirmed_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "confirmed_by_user_id" CHAR(36);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'vital_sign_sessions_confirmed_by_user_id_fkey'
  ) THEN
    ALTER TABLE "vital_sign_sessions"
      ADD CONSTRAINT "vital_sign_sessions_confirmed_by_user_id_fkey"
      FOREIGN KEY ("confirmed_by_user_id")
      REFERENCES "users"("user_id")
      ON DELETE SET NULL
      ON UPDATE CASCADE;
  END IF;
END $$;
