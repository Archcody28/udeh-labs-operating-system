/** Bounded, leased inventory of stale pending GitHub reservations. */
import { randomUUID } from "node:crypto";
import { withTransaction, getPool } from "./db.js";
import type { GitHubPendingReservationSnapshot } from "../domain/githubConnectionReconciliation.js";

export interface GitHubReservationReconciliationClaim {
  claimToken: string;
  leaseExpiresAt: Date;
  items: GitHubPendingReservationSnapshot[];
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
        WHERE r.status = 'pending' AND r.updated_at <= $1
        ORDER BY r.updated_at ASC, r.id ASC
        LIMIT $2`,
      [input.olderThan, limit],
    );
    return mapRows(result.rows);
  }

  /**
   * Atomically claims at most 100 stale pending reservations. SKIP LOCKED
   * prevents competing workers from receiving the same live lease. Expired
   * leases can be reclaimed. The returned token is a coordination identifier,
   * never a credential. No vault operation occurs here.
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
           SELECT r.id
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
         RETURNING r.organization_id, r.integration_id, r.actor_id,
                   r.integration_version, r.installation_id, r.credential_reference,
                   r.updated_at AS reservation_updated_at`,
        [input.olderThan, limit, claimToken, leaseExpiresAt],
      );
      const baseRows = result.rows;
      if (baseRows.length === 0) return [];
      const ids = baseRows.map((row) => row.integration_id);
      const states = await tx.query(
        `SELECT id, organization_id, kind, status, version
           FROM integrations
          WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      const byId = new Map(states.rows.map((row) => [String(row.id), row]));
      return baseRows.map((row) => {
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

  /** Release only this worker's still-pending leases; connected rows are untouched. */
  async releaseClaim(claimToken: string): Promise<number> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claimToken)) {
      throw new Error("valid reconciliation claim token is required");
    }
    const result = await getPool().query(
      `UPDATE github_connection_reservations
          SET reconciliation_claim_token = NULL,
              reconciliation_claimed_at = NULL,
              reconciliation_lease_expires_at = NULL
        WHERE reconciliation_claim_token = $1 AND status = 'pending'`,
      [claimToken],
    );
    return result.rowCount ?? 0;
  }
}
