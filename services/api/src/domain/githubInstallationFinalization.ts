/** Secure, retryable GitHub installation credential handoff.
 *
 * The vault and persistence ports are deliberately injected. This module never
 * falls back to EnvSecretVault or stores plaintext credentials in PostgreSQL.
 */
import { createHash, randomUUID } from "node:crypto";
import { ConflictError, ValidationError } from "./errors.js";
import type { GitHubInstallationCallbackResult } from "./githubInstallationConnection.js";

export interface GitHubInstallationToken {
  value: string;
  expiresAt: Date;
  permissions: Readonly<Record<string, string>>;
}

export interface GitHubInstallationTokenIssuer {
  createInstallationToken(installationId: string): Promise<GitHubInstallationToken>;
}

/** Production implementations must be backed by the approved secure vault/KMS. */
/**
 * A vault adapter may report a definite rejection or an unknown outcome.
 * "unknown" means the provider may have committed the write before a timeout,
 * connection loss, or lost response. Neither outcome authorizes DB commit.
 * A retry must obtain a fresh reservation generation and issue a fresh token;
 * the vault's atomic fencing check must reject any delayed older write.
 */
export class GitHubVaultWriteError extends Error {
  constructor(
    readonly outcome: "rejected" | "unknown",
    message = outcome === "unknown"
      ? "GitHub credential vault write outcome is unknown"
      : "GitHub credential vault rejected the write",
  ) {
    super(message);
    this.name = "GitHubVaultWriteError";
  }
}

export interface GitHubInstallationCredentialVault {
  /**
   * Atomically accept only a generation greater than the generation currently
   * stored for this reference. Repeating the same generation is idempotent only
   * for the exact same value and expiry; a different payload at that generation
   * must be rejected. Older generations must never overwrite newer ones.
   *
   * This check must be enforced by the vault itself, not by the caller.
   *
   * A rejected promise means the write was not confirmed. Adapters should use
   * GitHubVaultWriteError("rejected") only when non-application is certain and
   * GitHubVaultWriteError("unknown") when the provider may have applied it.
   * The finalizer never commits after either error and never assumes an unknown
   * outcome was rolled back. A later attempt reserves a newer generation and
   * issues a fresh token; delayed writes from the older generation must fail
   * atomically at the vault.
   */
  put(reference: string, generation: number, value: string, expiresAt: Date): Promise<void>;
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
  /** Monotonically increasing fencing generation issued by the reservation store. */
  writeGeneration: number;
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
  writeGeneration: number;
  credentialExpiresAt: Date;
  permissions: Readonly<Record<string, string>>;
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
  credentialExpiresAt?: string;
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
    private readonly tokenIssuer: GitHubInstallationTokenIssuer,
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
    if (!Number.isSafeInteger(reservation.writeGeneration) || reservation.writeGeneration < 1) {
      throw new ConflictError("GitHub connection reservation has no valid credential write generation");
    }
    if (reservation.status === "connected") {
      if (!reservation.accountId) throw new ConflictError("connected GitHub reservation has no account identity");
      return {
        status: "connected",
        accountId: reservation.accountId,
        credentialReference: reservation.credentialReference,
        duplicate: true,
      };
    }

    const token = await this.tokenIssuer.createInstallationToken(installation.installationId);
    if (!token.value || token.value.trim().length === 0 || !(token.expiresAt instanceof Date) ||
        !Number.isFinite(token.expiresAt.getTime()) || token.expiresAt.getTime() <= this.now()) {
      throw new ConflictError("GitHub returned an invalid or expired installation credential");
    }

    // External vault I/O occurs outside the database transaction. A failed
    // commit intentionally leaves the reservation + secret for safe retry.
    // Never revoke here: a database commit may have succeeded despite a lost
    // connection/response. A reconciler can later clean abandoned reservations.
    await this.vault.put(
      reservation.credentialReference,
      reservation.writeGeneration,
      token.value,
      token.expiresAt,
    );

    const committed = await this.store.commit({
      idempotencyKey,
      organizationId,
      actorId,
      integrationId,
      integrationVersion,
      installation,
      credentialReference: reservation.credentialReference,
      writeGeneration: reservation.writeGeneration,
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
