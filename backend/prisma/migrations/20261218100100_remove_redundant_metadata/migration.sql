-- Remove fields that are not populated or consumed by the application.
ALTER TABLE "appointments"
  DROP COLUMN IF EXISTS "suggested_reason";

ALTER TABLE "doctor_schedules"
  DROP COLUMN IF EXISTS "room_location";

ALTER TABLE "ecg_recordings"
  DROP COLUMN IF EXISTS "started_at",
  DROP COLUMN IF EXISTS "ended_at",
  DROP COLUMN IF EXISTS "preview_image_url",
  DROP COLUMN IF EXISTS "device_model",
  DROP COLUMN IF EXISTS "device_serial";
