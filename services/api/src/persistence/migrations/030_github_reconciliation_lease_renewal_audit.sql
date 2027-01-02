-- 030_github_reconciliation_lease_renewal_audit.sql
-- Record lease extensions in the append-only operational ledger.
ALTER TABLE github_reconciliation_audit_events
  DROP CONSTRAINT IF EXISTS github_reconciliation_audit_events_event_type_check;
ALTER TABLE github_reconciliation_audit_events
  ADD CONSTRAINT github_reconciliation_audit_events_event_type_check
  CHECK (event_type IN ('claim_acquired','lease_reclaimed','claim_released','lease_renewed'));
