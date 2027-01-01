import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  const c = await pool.query("SELECT count(*)::int AS n FROM schema_migrations");
  console.log("applied migrations: " + c.rows[0].n);
  if (c.rows[0].n !== 27) {
    throw new Error("expected 27 migrations");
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
  console.log("migrations 021 + 022 + 023 + 024 + 025 + 026 + 027 verified");
} finally {
  await pool.end();
}
