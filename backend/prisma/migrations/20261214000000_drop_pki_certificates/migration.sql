-- Gỡ PKI / CA khỏi hệ thống: xóa FK, cột tham chiếu và 2 bảng chứng thư số.
-- Lưu ý: dữ liệu trong doctor_certificates / pki_authorities sẽ MẤT vĩnh viễn (gồm private key đã mã hoá).

-- DropForeignKey
ALTER TABLE "prescriptions" DROP CONSTRAINT IF EXISTS "prescriptions_signature_certificate_id_fkey";

-- DropIndex
DROP INDEX IF EXISTS "prescriptions_signature_certificate_id_idx";

-- AlterTable
ALTER TABLE "prescriptions" DROP COLUMN IF EXISTS "signature_certificate_id";

-- DropTable (doctor_certificates có FK tới pki_authorities nên xóa trước)
DROP TABLE IF EXISTS "doctor_certificates";
DROP TABLE IF EXISTS "pki_authorities";
