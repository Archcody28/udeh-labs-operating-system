-- 024_github_installation_states.sql
-- One-time, tenant-bound GitHub App installation callback state.
-- Only SHA-256 state hashes are persisted; raw callback state is returned once.
CREATE TABLE IF NOT EXISTS github_installation_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash CHAR(64) NOT NULL UNIQUE,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  integration_version INTEGER NOT NULL CHECK (integration_version > 0),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS ix_github_installation_states_expiry
  ON github_installation_states (expires_at)
  WHERE consumed_at IS NULL;
