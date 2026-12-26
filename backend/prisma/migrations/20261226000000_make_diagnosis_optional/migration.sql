ALTER TABLE "diagnostic_orders" ALTER COLUMN "diagnosis_id" DROP NOT NULL;
ALTER TABLE "prescriptions" ALTER COLUMN "diagnosis_id" DROP NOT NULL;
