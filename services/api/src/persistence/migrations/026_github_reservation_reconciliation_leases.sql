-- 026_github_reservation_reconciliation_leases.sql
-- Short-lived coordination leases for bounded reconciliation inventory.
-- A lease does not authorize vault deletion or reservation state changes.
ALTER TABLE github_connection_reservations
  ADD COLUMN IF NOT EXISTS reconciliation_claim_token UUID,
  ADD COLUMN IF NOT EXISTS reconciliation_claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reconciliation_lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reconciliation_attempt_count INTEGER NOT NULL DEFAULT 0
    CHECK (reconciliation_attempt_count >= 0);

ALTER TABLE github_connection_reservations
  DROP CONSTRAINT IF EXISTS github_reservation_reconciliation_lease_consistency;
ALTER TABLE github_connection_reservations
  ADD CONSTRAINT github_reservation_reconciliation_lease_consistency CHECK (
    (reconciliation_claim_token IS NULL AND reconciliation_claimed_at IS NULL
      AND reconciliation_lease_expires_at IS NULL)
    OR
    (reconciliation_claim_token IS NOT NULL AND reconciliation_claimed_at IS NOT NULL
      AND reconciliation_lease_expires_at IS NOT NULL
      AND reconciliation_lease_expires_at > reconciliation_claimed_at)
  );

CREATE INDEX IF NOT EXISTS ix_github_connection_reservations_reconciliation_lease
  ON github_connection_reservations (reconciliation_lease_expires_at, updated_at)
  WHERE status = 'pending';
