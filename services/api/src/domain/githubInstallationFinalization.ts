/** Secure, retryable GitHub installation credential handoff.
 *
 * The vault and persistence ports are deliberately injected. This module never
 * falls back to EnvSecretVault or stores plaintext credentials in PostgreSQL.
 */
import { createHash, randomUUID } from "node:crypto";
import { ConflictError, ValidationError } from "./errors.js";
import type { GitHubInstallationCallbackResult } from "./githubInstallationConnection.js";
import type { GitHubAppClient } from "./integrationProviders/githubAppAuth.js";

export interface GitHubInstallationToken {
  value: string;
  expiresAt: Date;
  permissions: Record<string, string>;
}

export interface GitHubInstallationTokenIssuer {
  createInstallationToken(installationId: string): Promise<GitHubInstallationToken>;
}

/** Production implementations must be backed by the approved secure vault/KMS. */
export interface GitHubInstallationCredentialVault {
  /** Must atomically replace the value at the same reference on a safe retry. */
  put(reference: string, value: string, expiresAt: Date): Promise<void>;
}

export interface GitHubConnectionReservationInput {
  idempotencyKey: string;
  organizationId: string;
  actorId: string;
  integrationId: string;
  integrationVersion: number;
  installationId: string;
  proposedCredentialReference: string;
}

export interface GitHubConnectionReservation {
  credentialReference: string;
  status: "pending" | "connected";
  accountId?: string;
}

export interface GitHubConnectionCommitInput {
  idempotencyKey: string;
  organizationId: string;
  actorId: string;
  integrationId: string;
  integrationVersion: number;
  installation: GitHubInstallationCallbackResult["installation"];
  credentialReference: string;
  credentialExpiresAt: Date;
  permissions: Record<string, string>;
}

export interface GitHubConnectionCommitResult {
  status: "connected";
  accountId: string;
  credentialReference: string;
  duplicate: boolean;
}

/**
 * reserve() must atomically create or return the same reservation for a given
 * idempotency key. commit() must atomically persist the external account,
 * credential reference and pending->connected transition. A connected replay
 * returns the original result without creating another account or credential.
 */
export interface GitHubConnectionFinalizationStore {
  reserve(input: GitHubConnectionReservationInput): Promise<GitHubConnectionReservation>;
  commit(input: GitHubConnectionCommitInput): Promise<GitHubConnectionCommitResult>;
}

export interface GitHubInstallationFinalizationResult {
  status: "connected";
  accountId: string;
  credentialReference: string;
  duplicate: boolean;
  credentialExpiresAt: string;
}

export function githubConnectionIdempotencyKey(input: {
  organizationId: string;
  integrationId: string;
  integrationVersion: number;
  installationId: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([
      input.organizationId,
      input.integrationId,
      input.integrationVersion,
      input.installationId,
    ]))
    .digest("hex");
}

export class GitHubInstallationFinalizer {
  constructor(
    private readonly store: GitHubConnectionFinalizationStore,
    private readonly vault: GitHubInstallationCredentialVault,
    private readonly tokenIssuer: Pick<GitHubAppClient, "createInstallationToken"> | GitHubInstallationTokenIssuer,
    private readonly createReference: () => string = () => `vaultref:github-installation:${randomUUID()}`,
    private readonly now: () => number = Date.now,
  ) {}

  async finalize(callback: GitHubInstallationCallbackResult): Promise<GitHubInstallationFinalizationResult> {
    const { organizationId, actorId, integrationId, integrationVersion, installation } = callback;
    if (!organizationId || !actorId || !integrationId ||
        !Number.isInteger(integrationVersion) || integrationVersion < 1) {
      throw new ValidationError("complete GitHub installation binding is required");
    }
    if (!/^[1-9][0-9]*$/.test(installation.installationId) ||
        !/^[1-9][0-9]*$/.test(installation.accountId) ||
        !installation.accountLogin || !installation.accountType) {
      throw new ValidationError("validated GitHub installation identity is incomplete");
    }

    const idempotencyKey = githubConnectionIdempotencyKey({
      organizationId, integrationId, integrationVersion,
      installationId: installation.installationId,
    });
    const reservation = await this.store.reserve({
      idempotencyKey,
      organizationId,
      actorId,
      integrationId,
      integrationVersion,
      installationId: installation.installationId,
      proposedCredentialReference: this.createReference(),
    });

    if (!reservation.credentialReference) {
      throw new ConflictError("GitHub connection reservation has no credential reference");
    }
    if (reservation.status === "connected") {
      if (!reservation.accountId) throw new ConflictError("connected GitHub reservation has no account identity");
      return {
        status: "connected",
        accountId: reservation.accountId,
        credentialReference: reservation.credentialReference,
        duplicate: true,
        credentialExpiresAt: "",
      };
    }

    const token = await this.tokenIssuer.createInstallationToken(installation.installationId);
    if (!token.value || !(token.expiresAt instanceof Date) ||
        !Number.isFinite(token.expiresAt.getTime()) || token.expiresAt.getTime() <= this.now()) {
      throw new ConflictError("GitHub returned an invalid or expired installation credential");
    }

    // External vault I/O occurs outside the database transaction. A failed
    // commit intentionally leaves the reservation + secret for safe retry.
    // Never revoke here: a database commit may have succeeded despite a lost
    // connection/response. A reconciler can later clean abandoned reservations.
    await this.vault.put(reservation.credentialReference, token.value, token.expiresAt);

    const committed = await this.store.commit({
      idempotencyKey,
      organizationId,
      actorId,
      integrationId,
      integrationVersion,
      installation,
      credentialReference: reservation.credentialReference,
      credentialExpiresAt: token.expiresAt,
      permissions: token.permissions ?? {},
    });
    if (committed.credentialReference !== reservation.credentialReference) {
      throw new ConflictError("GitHub connection committed with an unexpected credential reference");
    }
    return {
      status: "connected",
      accountId: committed.accountId,
      credentialReference: committed.credentialReference,
      duplicate: committed.duplicate,
      credentialExpiresAt: token.expiresAt.toISOString(),
    };
  }
}
