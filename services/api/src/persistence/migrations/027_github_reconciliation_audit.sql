-- 027_github_reconciliation_audit.sql
-- Append-only operational history for bounded reservation reconciliation.
-- No credential values, claim tokens, or vault payloads are recorded.
CREATE TABLE IF NOT EXISTS github_reconciliation_audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  reservation_id UUID NOT NULL REFERENCES github_connection_reservations(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL CHECK (event_type IN ('claim_acquired','lease_reclaimed','claim_released')),
  attempt_count INTEGER NOT NULL CHECK (attempt_count > 0),
  lease_expires_at TIMESTAMPTZ,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_github_reconciliation_audit_org_time
  ON github_reconciliation_audit_events (organization_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ix_github_reconciliation_audit_type_time
  ON github_reconciliation_audit_events (event_type, occurred_at DESC);

-- Operational reporting reads aggregate event counts and current lease state.
-- Event rows intentionally have no UPDATE/DELETE application API.
