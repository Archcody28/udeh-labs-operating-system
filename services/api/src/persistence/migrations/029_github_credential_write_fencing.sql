-- 029_github_credential_write_fencing.sql
-- Monotonic generation for vault-enforced stale-writer rejection.
ALTER TABLE github_connection_reservations
  ADD COLUMN IF NOT EXISTS credential_write_generation BIGINT NOT NULL DEFAULT 0
    CHECK (credential_write_generation >= 0);
