-- Remove schema placeholders that have no implemented application behavior.
ALTER TABLE "users"
  DROP COLUMN IF EXISTS "mfa_enabled",
  DROP COLUMN IF EXISTS "mfa_secret";

ALTER TABLE "security_settings"
  DROP COLUMN IF EXISTS "idle_timeout_mins",
  DROP COLUMN IF EXISTS "mfa_required";

ALTER TABLE "user_profiles"
  DROP COLUMN IF EXISTS "additional_profile",
  DROP COLUMN IF EXISTS "fhir_resource_id";

ALTER TABLE "consents"
  DROP COLUMN IF EXISTS "checked_at";

ALTER TABLE "invoices"
  DROP COLUMN IF EXISTS "due_at";

ALTER TABLE "ai_model_versions"
  DROP COLUMN IF EXISTS "trained_at";

ALTER TABLE "ecg_anomaly_events"
  DROP COLUMN IF EXISTS "snippet_url";
