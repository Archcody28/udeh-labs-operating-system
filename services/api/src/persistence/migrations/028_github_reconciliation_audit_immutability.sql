-- 028_github_reconciliation_audit_immutability.sql
-- Enforce append-only audit semantics at the database boundary, not merely
-- through the absence of UPDATE/DELETE methods in the application repository.
CREATE OR REPLACE FUNCTION forbid_github_reconciliation_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'github reconciliation audit is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_github_reconciliation_audit_row_immutable
  ON github_reconciliation_audit_events;
CREATE TRIGGER trg_github_reconciliation_audit_row_immutable
  BEFORE UPDATE OR DELETE ON github_reconciliation_audit_events
  FOR EACH ROW EXECUTE FUNCTION forbid_github_reconciliation_audit_mutation();

DROP TRIGGER IF EXISTS trg_github_reconciliation_audit_truncate_immutable
  ON github_reconciliation_audit_events;
CREATE TRIGGER trg_github_reconciliation_audit_truncate_immutable
  BEFORE TRUNCATE ON github_reconciliation_audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_github_reconciliation_audit_mutation();

-- Keep normal application writes and reads as configured by existing grants,
-- while explicitly removing destructive privileges from the runtime role.
REVOKE UPDATE, DELETE, TRUNCATE
  ON TABLE github_reconciliation_audit_events FROM udehlabs_app;
