import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  const c = await pool.query("SELECT count(*)::int AS n FROM schema_migrations");
  console.log("applied migrations: " + c.rows[0].n);
  if (c.rows[0].n !== 31) {
    throw new Error("expected 31 migrations");
  }
  const r = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '021_billing.sql'",
  );
  if (r.rowCount !== 1) {
    throw new Error("021_billing.sql not applied");
  }
  const n = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '022_notifications_outbox.sql'",
  );
  if (n.rowCount !== 1) {
    throw new Error("022_notifications_outbox.sql not applied");
  }
  const o = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '023_notifications_outbox_actor_fix.sql'",
  );
  if (o.rowCount !== 1) {
    throw new Error("023_notifications_outbox_actor_fix.sql not applied");
  }
  const g = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '024_github_installation_states.sql'",
  );
  if (g.rowCount !== 1) {
    throw new Error("024_github_installation_states.sql not applied");
  }
  // The domain event actor is an opaque principal reference (TEXT), not a
  // users FK: agents and the "system" principal are legitimate actors.
  const col = await pool.query(
    `SELECT data_type FROM information_schema.columns
      WHERE table_name = 'domain_events' AND column_name = 'actor_user_id'`,
  );
  if (col.rowCount !== 1 || col.rows[0].data_type !== "text") {
    throw new Error("domain_events.actor_user_id must be TEXT");
  }
  const p = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '025_github_connection_reservations.sql'",
  );
  if (p.rowCount !== 1) {
    throw new Error("025_github_connection_reservations.sql not applied");
  }
  const reservation = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'github_connection_reservations'`,
  );
  const reservationColumns = new Set(reservation.rows.map((row) => row.column_name));
  for (const required of ["idempotency_key", "credential_reference", "external_account_id", "status"]) {
    if (!reservationColumns.has(required)) throw new Error("GitHub reservation schema missing " + required);
  }
  const q = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '026_github_reservation_reconciliation_leases.sql'",
  );
  if (q.rowCount !== 1) {
    throw new Error("026_github_reservation_reconciliation_leases.sql not applied");
  }
  const lease = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'github_connection_reservations'`,
  );
  const leaseColumns = new Set(lease.rows.map((row) => row.column_name));
  for (const required of ["reconciliation_claim_token", "reconciliation_claimed_at", "reconciliation_lease_expires_at", "reconciliation_attempt_count"]) {
    if (!leaseColumns.has(required)) throw new Error("GitHub reconciliation lease schema missing " + required);
  }
  const auditMigration = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '027_github_reconciliation_audit.sql'",
  );
  if (auditMigration.rowCount !== 1) {
    throw new Error("027_github_reconciliation_audit.sql not applied");
  }
  const auditTable = await pool.query(
    "SELECT 1 FROM information_schema.tables WHERE table_name = 'github_reconciliation_audit_events'",
  );
  if (auditTable.rowCount !== 1) {
    throw new Error("GitHub reconciliation audit table missing");
  }
  const immutableMigration = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '028_github_reconciliation_audit_immutability.sql'",
  );
  if (immutableMigration.rowCount !== 1) {
    throw new Error("028_github_reconciliation_audit_immutability.sql not applied");
  }
  const immutable = await pool.query(
    `SELECT
       EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_github_reconciliation_audit_row_immutable' AND NOT tgisinternal) AS row_trigger,
       EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_github_reconciliation_audit_truncate_immutable' AND NOT tgisinternal) AS truncate_trigger,
       has_table_privilege('udehlabs_app', 'github_reconciliation_audit_events', 'UPDATE') AS app_can_update,
       has_table_privilege('udehlabs_app', 'github_reconciliation_audit_events', 'DELETE') AS app_can_delete,
       has_table_privilege('udehlabs_app', 'github_reconciliation_audit_events', 'TRUNCATE') AS app_can_truncate,
       has_table_privilege('udehlabs_app', 'github_reconciliation_audit_events', 'SELECT') AS app_can_select,
       has_table_privilege('udehlabs_app', 'github_reconciliation_audit_events', 'INSERT') AS app_can_insert`,
  );
  const guard = immutable.rows[0];
  if (!guard.row_trigger || !guard.truncate_trigger ||
      guard.app_can_update || guard.app_can_delete || guard.app_can_truncate ||
      !guard.app_can_select || !guard.app_can_insert) {
    throw new Error("GitHub reconciliation audit runtime grants or immutability restrictions missing");
  }
  const fencingMigration = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '029_github_credential_write_fencing.sql'",
  );
  if (fencingMigration.rowCount !== 1) {
    throw new Error("029_github_credential_write_fencing.sql not applied");
  }
  const fencingColumn = await pool.query(
    `SELECT data_type FROM information_schema.columns
      WHERE table_name = 'github_connection_reservations'
        AND column_name = 'credential_write_generation'`,
  );
  if (fencingColumn.rowCount !== 1 || fencingColumn.rows[0].data_type !== "bigint") {
    throw new Error("GitHub credential write fencing generation column missing or invalid");
  }
  const renewalMigration = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '030_github_reconciliation_lease_renewal_audit.sql'",
  );
  if (renewalMigration.rowCount !== 1) {
    throw new Error("030_github_reconciliation_lease_renewal_audit.sql not applied");
  }
  const renewalConstraint = await pool.query(
    "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'github_reconciliation_audit_events'::regclass AND conname = 'github_reconciliation_audit_events_event_type_check'",
  );
  if (renewalConstraint.rowCount !== 1 || !renewalConstraint.rows[0].definition.includes("lease_renewed")) {
    throw new Error("GitHub reconciliation lease renewal audit event type missing");
  }
  const serviceIdentityMigration = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE version = '031_service_identity_and_secret_consumer_grants.sql'",
  );
  if (serviceIdentityMigration.rowCount !== 1) {
    throw new Error("031_service_identity_and_secret_consumer_grants.sql not applied");
  }
  const serviceIdentitySchema = await pool.query(
    `SELECT
       to_regclass('service_identities') IS NOT NULL AS identities,
       to_regclass('managed_secrets') IS NOT NULL AS secrets,
       to_regclass('secret_consumer_grants') IS NOT NULL AS grants,
       has_table_privilege('udehlabs_app','service_identities','SELECT') AS identity_read,
       has_table_privilege('udehlabs_app','service_identities','INSERT') AS identity_insert,
       has_table_privilege('udehlabs_app','managed_secrets','SELECT') AS secret_read,
       has_table_privilege('udehlabs_app','managed_secrets','UPDATE') AS secret_update,
       has_table_privilege('udehlabs_app','secret_consumer_grants','SELECT') AS grant_read,
       has_table_privilege('udehlabs_app','secret_consumer_grants','INSERT') AS grant_insert,
       has_table_privilege('udehlabs_app','secret_consumer_grants','UPDATE') AS grant_update`,
  );
  const serviceGuard = serviceIdentitySchema.rows[0];
  if (!serviceGuard.identities || !serviceGuard.secrets || !serviceGuard.grants ||
      !serviceGuard.identity_read || serviceGuard.identity_insert ||
      !serviceGuard.secret_read || serviceGuard.secret_update ||
      !serviceGuard.grant_read || serviceGuard.grant_insert || serviceGuard.grant_update) {
    throw new Error("service identity and secret grant schema or runtime least-privilege grants missing");
  }
  const grantConstraints = await pool.query(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = 'secret_consumer_grants'::regclass
        AND conname IN (
          'secret_consumer_grants_secret_org_fk',
          'secret_consumer_grants_service_org_fk',
          'secret_consumer_grants_valid_window',
          'secret_consumer_grants_operations'
        )`,
  );
  if (grantConstraints.rowCount !== 4) {
    throw new Error("secret consumer grant tenant and scope constraints missing");
  }
  console.log("migrations 021 + 022 + 023 + 024 + 025 + 026 + 027 + 028 + 029 + 030 + 031 verified");
} finally {
  await pool.end();
}
