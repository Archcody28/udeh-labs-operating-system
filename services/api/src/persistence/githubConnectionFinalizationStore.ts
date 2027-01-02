/** PostgreSQL implementation of the GitHub App connection reservation/commit port. */
import { withTransaction } from "./db.js";
import { AuditRepository } from "./auditRepository.js";
import { publishDomainEvent } from "../domain/domainEvents.js";
import type {
  GitHubConnectionCommitInput,
  GitHubConnectionCommitResult,
  GitHubConnectionFinalizationStore,
  GitHubConnectionReservation,
  GitHubConnectionReservationInput,
} from "../domain/githubInstallationFinalization.js";

const audits = new AuditRepository();

export class PostgresGitHubConnectionFinalizationStore implements GitHubConnectionFinalizationStore {
  async reserve(input: GitHubConnectionReservationInput): Promise<GitHubConnectionReservation> {
    return withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO github_connection_reservations
          (organization_id, integration_id, actor_id, integration_version,
           installation_id, idempotency_key, credential_reference)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (organization_id, idempotency_key) DO NOTHING`,
        [input.organizationId, input.integrationId, input.actorId, input.integrationVersion,
          input.installationId, input.idempotencyKey, input.proposedCredentialReference],
      );
      const result = await tx.query(
        `SELECT id, integration_id, actor_id, integration_version, installation_id,
                credential_reference, status, external_account_id,
                credential_write_generation
           FROM github_connection_reservations
          WHERE organization_id=$1 AND idempotency_key=$2
          FOR UPDATE`,
        [input.organizationId, input.idempotencyKey],
      );
      const row = result.rows[0];
      if (!row) throw new Error("GitHub connection reservation could not be loaded");
      if (String(row.integration_id) !== input.integrationId ||
          String(row.actor_id) !== input.actorId ||
          Number(row.integration_version) !== input.integrationVersion ||
          String(row.installation_id) !== input.installationId) {
        throw new Error("GitHub connection idempotency key binding conflict");
      }
      let writeGeneration = Number(row.credential_write_generation);
      if (row.status === "pending") {
        const advanced = await tx.query(
          `UPDATE github_connection_reservations
              SET credential_write_generation = credential_write_generation + 1,
                  version = version + 1
            WHERE id=$1 AND status='pending'
            RETURNING credential_write_generation`,
          [row.id],
        );
        if (advanced.rowCount !== 1) throw new Error("GitHub credential write generation could not be advanced");
        writeGeneration = Number(advanced.rows[0].credential_write_generation);
      }
      if (!Number.isSafeInteger(writeGeneration) || writeGeneration < 1) {
        throw new Error("GitHub credential write generation is invalid");
      }
      return {
        credentialReference: String(row.credential_reference),
        writeGeneration,
        status: row.status as "pending" | "connected",
        ...(row.external_account_id ? { accountId: String(row.external_account_id) } : {}),
      };
    });
  }

  async commit(input: GitHubConnectionCommitInput): Promise<GitHubConnectionCommitResult> {
    return withTransaction(async (tx) => {
      const reservationResult = await tx.query(
        `SELECT id, credential_reference, status, external_account_id,
                integration_id, actor_id, integration_version, installation_id,
                credential_write_generation
           FROM github_connection_reservations
          WHERE organization_id=$1 AND idempotency_key=$2
          FOR UPDATE`,
        [input.organizationId, input.idempotencyKey],
      );
      const reservation = reservationResult.rows[0];
      if (!reservation) throw new Error("GitHub connection reservation missing");
      if (String(reservation.integration_id) !== input.integrationId ||
          String(reservation.actor_id) !== input.actorId ||
          Number(reservation.integration_version) !== input.integrationVersion ||
          String(reservation.installation_id) !== input.installation.installationId ||
          String(reservation.credential_reference) !== input.credentialReference) {
        throw new Error("GitHub connection reservation binding mismatch");
      }
      if (reservation.status === "connected") {
        return {
          status: "connected",
          accountId: String(reservation.external_account_id),
          credentialReference: String(reservation.credential_reference),
          duplicate: true,
        };
      }

      if (Number(reservation.credential_write_generation) !== input.writeGeneration) {
        throw new Error("GitHub credential write generation is stale");
      }

      const integrationResult = await tx.query(
        `SELECT id, kind, status, version FROM integrations
          WHERE id=$1 AND organization_id=$2 FOR UPDATE`,
        [input.integrationId, input.organizationId],
      );
      const integration = integrationResult.rows[0];
      if (!integration || integration.kind !== "github" || integration.status !== "pending" ||
          Number(integration.version) !== input.integrationVersion) {
        throw new Error("GitHub integration is no longer pending at the reserved version");
      }

      const accountResult = await tx.query(
        `INSERT INTO external_accounts
          (integration_id, provider, external_account_id, external_owner, account_label,
           status, correlation_id)
         VALUES ($1,'github',$2,$3,$4,'connected',$5)
         ON CONFLICT (integration_id, provider, external_account_id)
           WHERE external_account_id <> ''
         DO UPDATE SET external_owner=EXCLUDED.external_owner,
                       account_label=EXCLUDED.account_label,
                       status='connected', updated_at=now()
         RETURNING id`,
        [input.integrationId, input.installation.accountId,
          input.installation.accountLogin, input.installation.accountType, input.idempotencyKey],
      );
      const accountId = String(accountResult.rows[0].id);

      await tx.query(
        `INSERT INTO integration_credentials
          (integration_id, provider, credential_name, credential_reference, status)
         VALUES ($1,'github',$2,$3,'active')
         ON CONFLICT (integration_id, provider, credential_name)
         DO UPDATE SET credential_reference=EXCLUDED.credential_reference,
                       status='active', version=integration_credentials.version+1,
                       updated_at=now()`,
        [input.integrationId, `installation-token:${input.installation.installationId}`,
          input.credentialReference],
      );

      const moved = await tx.query(
        `UPDATE integrations SET status='connected', version=version+1, updated_at=now()
          WHERE id=$1 AND organization_id=$2 AND status='pending' AND version=$3
          RETURNING id`,
        [input.integrationId, input.organizationId, input.integrationVersion],
      );
      if (moved.rowCount !== 1) throw new Error("GitHub integration optimistic transition failed");

      await tx.query(
        `UPDATE github_connection_reservations
            SET status='connected', external_account_id=$3,
                credential_expires_at=$4, permissions=$5::jsonb,
                reconciliation_claim_token=NULL,
                reconciliation_claimed_at=NULL,
                reconciliation_lease_expires_at=NULL,
                version=version+1, updated_at=now()
          WHERE id=$1 AND organization_id=$2 AND status='pending'
            AND credential_write_generation=$6`,
        [reservation.id, input.organizationId, accountId, input.credentialExpiresAt,
          JSON.stringify(input.permissions), input.writeGeneration],
      );

      const auditContext = {
        organizationId: input.organizationId,
        actorId: input.actorId,
        principalType: "human" as const,
        correlationId: input.idempotencyKey,
      };
      await audits.append(
        auditContext,
        "integration.connected",
        "integration",
        input.integrationId,
        "success",
        { provider: "github", externalAccountId: input.installation.accountId,
          credentialReference: input.credentialReference },
        tx,
      );
      await publishDomainEvent(tx, {
        organizationId: input.organizationId,
        eventType: "integration.connected",
        aggregateType: "integration",
        aggregateId: input.integrationId,
        actorUserId: input.actorId,
        principalType: "human",
        payload: { integrationId: input.integrationId, kind: "github" },
        correlationId: input.idempotencyKey,
      });

      return {
        status: "connected",
        accountId,
        credentialReference: input.credentialReference,
        duplicate: false,
      };
    });
  }
}
