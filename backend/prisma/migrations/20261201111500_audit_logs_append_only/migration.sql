-- Đảm bảo bảng audit_logs là append-only ở tầng PostgreSQL (chặn mọi thao tác UPDATE và DELETE).
CREATE OR REPLACE FUNCTION audit_logs_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Bảng audit_logs là append-only: không được phép % bản ghi nhật ký kiểm toán', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;

CREATE TRIGGER trg_audit_logs_immutable
BEFORE UPDATE OR DELETE ON audit_logs
FOR EACH ROW
EXECUTE FUNCTION audit_logs_immutable();
