/** Bounded, leased inventory of stale pending GitHub reservations. */
import { randomUUID } from "node:crypto";
import { withTransaction, getPool } from "./db.js";
import type { GitHubPendingReservationSnapshot } from "../domain/githubConnectionReconciliation.js";

export interface GitHubReservationReconciliationClaim {
  claimToken: string;
  leaseExpiresAt: Date;
  items: GitHubPendingReservationSnapshot[];
}

export interface GitHubReconciliationOperationalSummary {
  since: string;
  claimAcquired: number;
  leaseReclaimed: number;
  claimReleased: number;
  leaseRenewed: number;
  pendingReservations: number;
  activeLeases: number;
  expiredLeases: number;
  oldestPendingAt: string | null;
}

function validateCutoff(value: Date): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new Error("valid reconciliation cutoff is required");
  }
}

function validateLimit(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new Error("reconciliation limit must be an integer between 1 and 100");
  }
}

function mapRows(rows: Array<Record<string, unknown>>): GitHubPendingReservationSnapshot[] {
  return rows.map((row) => ({
    organizationId: String(row.organization_id),
    integrationId: String(row.integration_id),
    actorId: String(row.actor_id),
    integrationVersion: Number(row.integration_version),
    installationId: String(row.installation_id),
    credentialReference: String(row.credential_reference),
    reservationUpdatedAt: new Date(row.reservation_updated_at as Date),
    integrationKind: row.integration_kind === null ? null : String(row.integration_kind),
    integrationStatus: row.integration_status === null ? null : String(row.integration_status),
    currentIntegrationVersion: row.current_integration_version === null
      ? null
      : Number(row.current_integration_version),
  }));
}

export class PostgresGitHubConnectionReconciliationRepository {
  async listStalePending(input: {
    olderThan: Date;
    limit?: number;
  }): Promise<GitHubPendingReservationSnapshot[]> {
    validateCutoff(input.olderThan);
    const limit = input.limit ?? 50;
    validateLimit(limit);

    const result = await getPool().query(
      `SELECT r.organization_id, r.integration_id, r.actor_id,
              r.integration_version, r.installation_id, r.credential_reference,
              r.updated_at AS reservation_updated_at,
              i.kind AS integration_kind, i.status AS integration_status,
              i.version AS current_integration_version
         FROM github_connection_reservations r
         LEFT JOIN integrations i
           ON i.id = r.integration_id AND i.organization_id = r.organization_id
        WHERE r.status = 'pending' AND r.created_at <= $1
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT $2`,
      [input.olderThan, limit],
    );
    return mapRows(result.rows);
  }

  /**
   * Atomically claims at most 100 stale pending reservations. SKIP LOCKED
   * prevents competing workers from receiving the same live lease. Expired
   * leases can be reclaimed. Claim/reclaim audit rows are committed in the
   * same transaction as the lease update. No vault operation occurs here.
   */
  async claimStalePending(input: {
    olderThan: Date;
    limit?: number;
    leaseMs?: number;
  }): Promise<GitHubReservationReconciliationClaim> {
    validateCutoff(input.olderThan);
    const limit = input.limit ?? 50;
    validateLimit(limit);
    const leaseMs = input.leaseMs ?? 60_000;
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 900_000) {
      throw new Error("reconciliation lease must be between 1000 and 900000 milliseconds");
    }
    const claimToken = randomUUID();
    const leaseExpiresAt = new Date(Date.now() + leaseMs);

    const rows = await withTransaction(async (tx) => {
      const result = await tx.query(
        `WITH candidates AS (
           SELECT r.id,
                  (r.reconciliation_lease_expires_at IS NOT NULL) AS was_expired
             FROM github_connection_reservations r
            WHERE r.status = 'pending'
              AND r.created_at <= $1
              AND (r.reconciliation_lease_expires_at IS NULL
                   OR r.reconciliation_lease_expires_at <= now())
            ORDER BY r.created_at ASC, r.id ASC
            FOR UPDATE SKIP LOCKED
            LIMIT $2
         )
         UPDATE github_connection_reservations r
            SET reconciliation_claim_token = $3,
                reconciliation_claimed_at = now(),
                reconciliation_lease_expires_at = $4,
                reconciliation_attempt_count = reconciliation_attempt_count + 1
           FROM candidates c
          WHERE r.id = c.id
         RETURNING r.id, r.organization_id, r.integration_id, r.actor_id,
                   r.integration_version, r.installation_id, r.credential_reference,
                   r.updated_at AS reservation_updated_at,
                   r.reconciliation_attempt_count,
                   r.reconciliation_lease_expires_at,
                   c.was_expired`,
        [input.olderThan, limit, claimToken, leaseExpiresAt],
      );
      const claimed = result.rows;
      if (claimed.length === 0) return [];
      for (const row of claimed) {
        await tx.query(
          `INSERT INTO github_reconciliation_audit_events
             (organization_id, reservation_id, event_type, attempt_count, lease_expires_at)
           VALUES ($1,$2,$3,$4,$5)`,
          [row.organization_id, row.id, row.was_expired ? "lease_reclaimed" : "claim_acquired",
            row.reconciliation_attempt_count, row.reconciliation_lease_expires_at],
        );
      }
      const ids = claimed.map((row) => row.integration_id);
      const states = await tx.query(
        `SELECT id, organization_id, kind, status, version
           FROM integrations
          WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      const byId = new Map(states.rows.map((row) => [String(row.id), row]));
      return claimed.map((row) => {
        const integration = byId.get(String(row.integration_id));
        return {
          ...row,
          integration_kind: integration?.kind ?? null,
          integration_status: integration?.status ?? null,
          current_integration_version: integration?.version ?? null,
        };
      });
    });

    return { claimToken, leaseExpiresAt, items: mapRows(rows) };
  }

  /**
   * Re-read the reservation and its integration under row locks immediately
   * before a caller considers retrying finalization. Returns null when this
   * worker no longer owns a live lease or the reservation is no longer pending.
   *
   * This is a fresh observation, not a durable authorization to retry: the
   * normal finalization path must still reserve a new fencing generation and
   * validate the integration again when committing.
   */
  async revalidateClaimedReservation(input: {
    claimToken: string;
    integrationId: string;
  }): Promise<GitHubPendingReservationSnapshot | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.claimToken)) {
      throw new Error("valid reconciliation claim token is required");
    }
    if (!input.integrationId.trim()) {
      throw new Error("integration ID is required");
    }
    return withTransaction(async (tx) => {
      const reservationResult = await tx.query(
        `SELECT organization_id, integration_id, actor_id, integration_version,
                installation_id, credential_reference, updated_at AS reservation_updated_at
           FROM github_connection_reservations
          WHERE integration_id = $1
            AND reconciliation_claim_token = $2
            AND status = 'pending'
            AND reconciliation_lease_expires_at > now()
          FOR UPDATE`,
        [input.integrationId, input.claimToken],
      );
      const reservation = reservationResult.rows[0];
      if (!reservation) return null;

      const integrationResult = await tx.query(
        `SELECT kind, status, version
           FROM integrations
          WHERE id = $1 AND organization_id = $2
          FOR UPDATE`,
        [reservation.integration_id, reservation.organization_id],
      );
      const integration = integrationResult.rows[0];
      return mapRows([{
        ...reservation,
        integration_kind: integration?.kind ?? null,
        integration_status: integration?.status ?? null,
        current_integration_version: integration?.version ?? null,
      }])[0];
    });
  }

  /**
   * Extend only leases still owned by this token and not yet expired. An
   * expired lease cannot be revived: a worker must reacquire it with a new
   * token after the normal claim path has made it available.
   */
  async renewClaim(claimToken: string, leaseMs = 60_000): Promise<number> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claimToken)) {
      throw new Error("valid reconciliation claim token is required");
    }
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 900_000) {
      throw new Error("reconciliation lease must be between 1000 and 900000 milliseconds");
    }
    return withTransaction(async (tx) => {
      const result = await tx.query(
        `UPDATE github_connection_reservations
            SET reconciliation_lease_expires_at = now() + ($2 * interval '1 millisecond')
          WHERE reconciliation_claim_token = $1
            AND status = 'pending'
            AND reconciliation_lease_expires_at > now()
          RETURNING id, organization_id, reconciliation_attempt_count,
                    reconciliation_lease_expires_at`,
        [claimToken, leaseMs],
      );
      for (const row of result.rows) {
        await tx.query(
          `INSERT INTO github_reconciliation_audit_events
             (organization_id, reservation_id, event_type, attempt_count, lease_expires_at)
           VALUES ($1,$2,'lease_renewed',$3,$4)`,
          [row.organization_id, row.id, row.reconciliation_attempt_count,
            row.reconciliation_lease_expires_at],
        );
      }
      return result.rowCount ?? 0;
    });
  }

  /** Release only this worker's still-pending leases and audit each release atomically. */
  async releaseClaim(claimToken: string): Promise<number> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claimToken)) {
      throw new Error("valid reconciliation claim token is required");
    }
    return withTransaction(async (tx) => {
      const result = await tx.query(
        `UPDATE github_connection_reservations
            SET reconciliation_claim_token = NULL,
                reconciliation_claimed_at = NULL,
                reconciliation_lease_expires_at = NULL
          WHERE reconciliation_claim_token = $1 AND status = 'pending'
          RETURNING id, organization_id, reconciliation_attempt_count`,
        [claimToken],
      );
      for (const row of result.rows) {
        await tx.query(
          `INSERT INTO github_reconciliation_audit_events
             (organization_id, reservation_id, event_type, attempt_count)
           VALUES ($1,$2,'claim_released',$3)`,
          [row.organization_id, row.id, row.reconciliation_attempt_count],
        );
      }
      return result.rowCount ?? 0;
    });
  }

  /** Aggregate-only operational report; no tenant IDs, installation IDs, or vault references leave storage. */
  async getOperationalSummary(input: { since: Date }): Promise<GitHubReconciliationOperationalSummary> {
    validateCutoff(input.since);
    const result = await getPool().query(
      `SELECT
         (SELECT count(*)::int FROM github_reconciliation_audit_events
           WHERE event_type='claim_acquired' AND occurred_at >= $1) AS claim_acquired,
         (SELECT count(*)::int FROM github_reconciliation_audit_events
           WHERE event_type='lease_reclaimed' AND occurred_at >= $1) AS lease_reclaimed,
         (SELECT count(*)::int FROM github_reconciliation_audit_events
           WHERE event_type='claim_released' AND occurred_at >= $1) AS claim_released,
         (SELECT count(*)::int FROM github_reconciliation_audit_events
           WHERE event_type='lease_renewed' AND occurred_at >= $1) AS lease_renewed,
         (SELECT count(*)::int FROM github_connection_reservations
           WHERE status='pending') AS pending_reservations,
         (SELECT count(*)::int FROM github_connection_reservations
           WHERE status='pending' AND reconciliation_lease_expires_at > now()) AS active_leases,
         (SELECT count(*)::int FROM github_connection_reservations
           WHERE status='pending' AND reconciliation_lease_expires_at <= now()) AS expired_leases,
         (SELECT min(created_at) FROM github_connection_reservations
           WHERE status='pending') AS oldest_pending_at`,
      [input.since],
    );
    const row = result.rows[0];
    return {
      since: input.since.toISOString(),
      claimAcquired: Number(row.claim_acquired),
      leaseReclaimed: Number(row.lease_reclaimed),
      claimReleased: Number(row.claim_released),
      leaseRenewed: Number(row.lease_renewed),
      pendingReservations: Number(row.pending_reservations),
      activeLeases: Number(row.active_leases),
      expiredLeases: Number(row.expired_leases),
      oldestPendingAt: row.oldest_pending_at ? new Date(row.oldest_pending_at).toISOString() : null,
    };
  }
}
