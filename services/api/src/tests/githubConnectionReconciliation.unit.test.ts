import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyGitHubPendingReservation,
  planGitHubReservationReconciliation,
  type GitHubPendingReservationSnapshot,
} from "../domain/githubConnectionReconciliation.js";

function snapshot(
  overrides: Partial<GitHubPendingReservationSnapshot> = {},
): GitHubPendingReservationSnapshot {
  return {
    organizationId: "org-1",
    integrationId: "integration-1",
    actorId: "actor-1",
    integrationVersion: 4,
    installationId: "12345",
    credentialReference: "vaultref:github:opaque",
    reservationUpdatedAt: new Date("2027-01-01T00:00:00.000Z"),
    integrationKind: "github",
    integrationStatus: "pending",
    currentIntegrationVersion: 4,
    ...overrides,
  };
}

describe("GitHub pending reservation reconciliation planning", () => {
  it("classifies a matching pending integration as retryable", () => {
    const item = classifyGitHubPendingReservation(snapshot());
    assert.equal(item.disposition, "retryable");
    assert.match(item.reason, /newer fencing generation/);
    assert.equal(item.credentialReference, "vaultref:github:opaque");
    assert.equal(item.credentialState, "unknown");
    assert.equal(item.automaticCleanupAllowed, false);
  });

  it("classifies changed, connected, missing, or wrong-kind integrations as superseded", () => {
    const variants = [
      snapshot({ integrationStatus: "connected" }),
      snapshot({ currentIntegrationVersion: 5 }),
      snapshot({ integrationKind: "gitlab" }),
      snapshot({ integrationStatus: null, currentIntegrationVersion: null }),
    ];
    for (const row of variants) {
      const item = classifyGitHubPendingReservation(row);
      assert.equal(item.disposition, "superseded");
      assert.equal(item.credentialState, "unknown");
      assert.equal(item.automaticCleanupAllowed, false);
    }
  });

  it("plans each candidate without mutating or exposing credential material", () => {
    const rows = [snapshot(), snapshot({ integrationVersion: 3 })];
    const plan = planGitHubReservationReconciliation(rows);
    assert.deepEqual(plan.map((item) => item.disposition), ["retryable", "superseded"]);
    assert.equal(JSON.stringify(plan).includes("installation-token"), false);
    assert.equal(JSON.stringify(plan).includes("private-key"), false);
    assert.ok(plan.every((item) => item.credentialState === "unknown"));
    assert.ok(plan.every((item) => item.automaticCleanupAllowed === false));
    assert.equal(rows[0].integrationStatus, "pending");
  });
});
