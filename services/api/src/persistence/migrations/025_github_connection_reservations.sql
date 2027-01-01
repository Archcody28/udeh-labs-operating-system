-- 025_github_connection_reservations.sql
-- Durable idempotency ledger for GitHub App installation finalization.
-- Raw tokens are NEVER stored here; only a vault reference and safe metadata.
CREATE TABLE IF NOT EXISTS github_connection_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  integration_id UUID NOT NULL REFERENCES integrations(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  integration_version INTEGER NOT NULL CHECK (integration_version > 0),
  installation_id TEXT NOT NULL CHECK (installation_id ~ '^[1-9][0-9]*$'),
  idempotency_key CHAR(64) NOT NULL,
  credential_reference TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','connected')),
  external_account_id UUID REFERENCES external_accounts(id) ON DELETE RESTRICT,
  credential_expires_at TIMESTAMPTZ,
  permissions JSONB NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT github_connection_reservation_completion CHECK (
    (status = 'pending' AND external_account_id IS NULL AND credential_expires_at IS NULL)
    OR
    (status = 'connected' AND external_account_id IS NOT NULL AND credential_expires_at IS NOT NULL)
  ),
  CONSTRAINT ux_github_connection_reservation_idem UNIQUE (organization_id, idempotency_key),
  CONSTRAINT ux_github_connection_reservation_identity UNIQUE
    (organization_id, integration_id, integration_version, installation_id)
);
CREATE INDEX IF NOT EXISTS ix_github_connection_reservations_pending
  ON github_connection_reservations (updated_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS ix_github_connection_reservations_integration
  ON github_connection_reservations (organization_id, integration_id, status);
DROP TRIGGER IF EXISTS trg_github_connection_reservations_updated ON github_connection_reservations;
CREATE TRIGGER trg_github_connection_reservations_updated
  BEFORE UPDATE ON github_connection_reservations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The integration credential row is stable across safe retries. The vault
-- reference remains opaque and is the only credential value persisted here.
CREATE UNIQUE INDEX IF NOT EXISTS ux_integration_credentials_provider_name
  ON integration_credentials (integration_id, provider, credential_name);
