/** Read-only reconciliation planning for incomplete GitHub installation finalizations.
 *
 * This module never deletes vault material or mutates reservations. It classifies
 * stale pending rows so an operator/reconciler can distinguish safe retries from
 * superseded work before a vault with verified cleanup semantics is available.
 */
export interface GitHubPendingReservationSnapshot {
  organizationId: string;
  integrationId: string;
  actorId: string;
  integrationVersion: number;
  installationId: string;
  credentialReference: string;
  reservationUpdatedAt: Date;
  integrationKind: string | null;
  integrationStatus: string | null;
  currentIntegrationVersion: number | null;
}

export type GitHubReservationReconciliationDisposition =
  | "retryable"
  | "superseded";

export interface GitHubReservationReconciliationItem {
  organizationId: string;
  integrationId: string;
  actorId: string;
  integrationVersion: number;
  installationId: string;
  credentialReference: string;
  reservationUpdatedAt: string;
  disposition: GitHubReservationReconciliationDisposition;
  /** Vault state cannot be inferred from a pending database reservation. */
  credentialState: "unknown";
  /** Reconciliation inventory never authorizes credential deletion. */
  automaticCleanupAllowed: false;
  reason: string;
}

export function classifyGitHubPendingReservation(
  row: GitHubPendingReservationSnapshot,
): GitHubReservationReconciliationItem {
  const retryable = row.integrationKind === "github" &&
    row.integrationStatus === "pending" &&
    row.currentIntegrationVersion === row.integrationVersion;

  return {
    organizationId: row.organizationId,
    integrationId: row.integrationId,
    actorId: row.actorId,
    integrationVersion: row.integrationVersion,
    installationId: row.installationId,
    credentialReference: row.credentialReference,
    reservationUpdatedAt: row.reservationUpdatedAt.toISOString(),
    disposition: retryable ? "retryable" : "superseded",
    credentialState: "unknown",
    automaticCleanupAllowed: false,
    reason: retryable
      ? "Integration is still pending at the reserved version; retry finalization with the same idempotency identity so the reservation issues a newer fencing generation. Vault state remains unknown."
      : "Integration state or version no longer matches the reservation; do not retry or delete vault material automatically. Vault state remains unknown and requires provider-backed review.",
  };
}

export function planGitHubReservationReconciliation(
  rows: readonly GitHubPendingReservationSnapshot[],
): GitHubReservationReconciliationItem[] {
  return rows.map(classifyGitHubPendingReservation);
}
