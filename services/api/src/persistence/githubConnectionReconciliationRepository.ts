/** Bounded, tenant-scoped inventory of stale pending GitHub reservations. */
import { getPool } from "./db.js";
import type { GitHubPendingReservationSnapshot } from "../domain/githubConnectionReconciliation.js";

export class PostgresGitHubConnectionReconciliationRepository {
  async listStalePending(input: {
    olderThan: Date;
    limit?: number;
  }): Promise<GitHubPendingReservationSnapshot[]> {
    if (!(input.olderThan instanceof Date) || !Number.isFinite(input.olderThan.getTime())) {
      throw new Error("valid reconciliation cutoff is required");
    }
    const limit = input.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("reconciliation limit must be an integer between 1 and 100");
    }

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

    return result.rows.map((row) => ({
      organizationId: String(row.organization_id),
      integrationId: String(row.integration_id),
      actorId: String(row.actor_id),
      integrationVersion: Number(row.integration_version),
      installationId: String(row.installation_id),
      credentialReference: String(row.credential_reference),
      reservationUpdatedAt: new Date(row.reservation_updated_at),
      integrationKind: row.integration_kind === null ? null : String(row.integration_kind),
      integrationStatus: row.integration_status === null ? null : String(row.integration_status),
      currentIntegrationVersion: row.current_integration_version === null
        ? null
        : Number(row.current_integration_version),
    }));
  }
}
