/** Durable one-time GitHub installation callback state. */
import { createHash } from "node:crypto";
import { getPool } from "./db.js";

export interface GitHubInstallationStateRecord {
  organizationId: string;
  integrationId: string;
  actorId: string;
  integrationVersion: number;
}

export interface GitHubInstallationStateStore {
  create(stateHash: string, record: GitHubInstallationStateRecord, expiresAt: Date): Promise<void>;
  consume(stateHash: string, now: Date): Promise<GitHubInstallationStateRecord | null>;
}

export class PostgresGitHubInstallationStateStore implements GitHubInstallationStateStore {
  async create(stateHash: string, record: GitHubInstallationStateRecord, expiresAt: Date): Promise<void> {
    await getPool().query(
      `INSERT INTO github_installation_states
       (state_hash, organization_id, integration_id, actor_id, integration_version, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [stateHash, record.organizationId, record.integrationId, record.actorId, record.integrationVersion, expiresAt],
    );
  }

  async consume(stateHash: string, now: Date): Promise<GitHubInstallationStateRecord | null> {
    const result = await getPool().query(
      `UPDATE github_installation_states
       SET consumed_at = $2
       WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > $2
       RETURNING organization_id, integration_id, actor_id, integration_version`,
      [stateHash, now],
    );
    const row = result.rows[0];
    return row ? {
      organizationId: String(row.organization_id),
      integrationId: String(row.integration_id),
      actorId: String(row.actor_id),
      integrationVersion: Number(row.integration_version),
    } : null;
  }
}

export function hashGitHubInstallationState(state: string): string {
  return createHash("sha256").update(state, "utf8").digest("hex");
}
