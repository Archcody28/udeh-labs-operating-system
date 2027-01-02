-- 031_service_identity_and_secret_consumer_grants.sql
-- Provider-neutral metadata only. No proof material, plaintext, ciphertext,
-- wrapped DEKs, or KMS credentials are stored by this migration.
CREATE TABLE IF NOT EXISTS service_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  workload TEXT NOT NULL CHECK (char_length(btrim(workload)) BETWEEN 1 AND 160),
  proof_type TEXT NOT NULL CHECK (char_length(btrim(proof_type)) BETWEEN 1 AND 80),
  proof_binding_id TEXT NOT NULL CHECK (char_length(btrim(proof_binding_id)) BETWEEN 1 AND 240),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  authenticated_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  UNIQUE (organization_id, proof_type, proof_binding_id)
);
CREATE INDEX IF NOT EXISTS ix_service_identities_org_status
  ON service_identities (organization_id, status);

DROP TRIGGER IF EXISTS trg_service_identities_updated ON service_identities;
CREATE TRIGGER trg_service_identities_updated BEFORE UPDATE ON service_identities
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Secret metadata is an opaque pointer to an eventual provider-backed vault.
-- This table deliberately contains no secret material.
CREATE TABLE IF NOT EXISTS managed_secrets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  secret_reference TEXT NOT NULL UNIQUE
    CHECK (char_length(btrim(secret_reference)) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','revoked','expired')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);
CREATE INDEX IF NOT EXISTS ix_managed_secrets_org_status
  ON managed_secrets (organization_id, status);

DROP TRIGGER IF EXISTS trg_managed_secrets_updated ON managed_secrets;
CREATE TRIGGER trg_managed_secrets_updated BEFORE UPDATE ON managed_secrets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS secret_consumer_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  secret_id UUID NOT NULL,
  service_identity_id UUID NOT NULL,
  purpose TEXT NOT NULL CHECK (char_length(btrim(purpose)) BETWEEN 1 AND 160),
  operations TEXT[] NOT NULL DEFAULT ARRAY['use']::TEXT[],
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  not_before TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT secret_consumer_grants_valid_window
    CHECK (expires_at > not_before),
  CONSTRAINT secret_consumer_grants_operations
    CHECK (cardinality(operations) > 0 AND operations <@ ARRAY['use']::TEXT[]),
  CONSTRAINT secret_consumer_grants_secret_org_fk
    FOREIGN KEY (secret_id, organization_id)
    REFERENCES managed_secrets(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT secret_consumer_grants_service_org_fk
    FOREIGN KEY (service_identity_id, organization_id)
    REFERENCES service_identities(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT secret_consumer_grants_unique_scope
    UNIQUE (organization_id, secret_id, service_identity_id, purpose)
);
CREATE INDEX IF NOT EXISTS ix_secret_consumer_grants_lookup
  ON secret_consumer_grants
    (organization_id, secret_id, service_identity_id, purpose, status);

DROP TRIGGER IF EXISTS trg_secret_consumer_grants_updated ON secret_consumer_grants;
CREATE TRIGGER trg_secret_consumer_grants_updated BEFORE UPDATE ON secret_consumer_grants
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Runtime may evaluate identity/secret/grant metadata but cannot provision,
-- rebind, grant, revoke, or delete these records directly. Provisioning and
-- lifecycle operations require a separately approved control-plane boundary.
GRANT SELECT ON TABLE service_identities, managed_secrets, secret_consumer_grants TO udehlabs_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE
  ON TABLE service_identities, managed_secrets, secret_consumer_grants FROM udehlabs_app;
