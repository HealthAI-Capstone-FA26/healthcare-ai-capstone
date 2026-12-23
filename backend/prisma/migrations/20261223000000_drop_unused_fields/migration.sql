-- Chặn mất ngưỡng theo giới tính: dừng migration nếu cột gender còn dữ liệu.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "vital_sign_thresholds" WHERE "gender" IS NOT NULL) THEN
    RAISE EXCEPTION 'vital_sign_thresholds.gender còn dữ liệu, cần gộp ngưỡng trước khi xóa cột';
  END IF;
END $$;

ALTER TABLE "ai_model_versions" DROP COLUMN "evaluation_metrics";
ALTER TABLE "result_parameters" DROP COLUMN "allowed_values";
ALTER TABLE "vital_sign_thresholds" DROP COLUMN "gender";
ALTER TABLE "service_catalog" DROP COLUMN "specimen_type";
ALTER TABLE "icd10_codes" DROP COLUMN "icd10_name_vi";
ALTER TABLE "drug_catalog" DROP COLUMN "national_list_code";
