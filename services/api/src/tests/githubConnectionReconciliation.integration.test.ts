// Real PostgreSQL tests for leased GitHub reservation reconciliation.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const hasDb = !!process.env.DATABASE_URL;

describe("GitHub reservation reconciliation leases (PostgreSQL)", { skip: !hasDb } as never, () => {
  before(async () => {
    const { migrateUp } = await import("../persistence/migrate.js");
    await migrateUp(process.env.DATABASE_URL as string);
  });

  async function createReservation(index: number) {
    const { OrganizationRepository } = await import("../persistence/tenancyRepositories.js");
    const { integrationService } = await import("../domain/integrationService.js");
    const { PostgresGitHubConnectionFinalizationStore } = await import("../persistence/githubConnectionFinalizationStore.js");
    const { getPool } = await import("../persistence/db.js");
    const suffix = randomUUID().replace(/-/g, "");
    const org = await new OrganizationRepository().create("GitHub lease " + suffix, "gh-lease-" + suffix);
    const ctx = {
      organizationId: org.id,
      actorId: "github-lease-test-actor",
      principalType: "human" as const,
      correlationId: "github-lease-" + suffix,
    };
    const integration = await integrationService.create(ctx as never, "github", {}) as { id: string; version: number };
    const installationId = String(70000000 + index);
    const idempotencyKey = randomUUID().replace(/-/g, "").padEnd(64, "a").slice(0, 64);
    const credentialReference = "vaultref:github:lease:" + suffix;
    const store = new PostgresGitHubConnectionFinalizationStore();
    await store.reserve({
      idempotencyKey,
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      integrationId: integration.id,
      integrationVersion: integration.version,
      installationId,
      proposedCredentialReference: credentialReference,
    });
    const pool = getPool();
    await pool.query(
      "UPDATE github_connection_reservations SET created_at=now()-interval '2 hours', updated_at=now()-interval '2 hours' WHERE organization_id=$1 AND idempotency_key=$2",
      [ctx.organizationId, idempotencyKey],
    );
    return { pool, organizationId: ctx.organizationId, integrationId: integration.id, idempotencyKey, credentialReference };
  }

  it("claims stale reservations exclusively, recovers expired leases, and audits each transition", async () => {
    const { PostgresGitHubConnectionReconciliationRepository } = await import("../persistence/githubConnectionReconciliationRepository.js");
    const a = await createReservation(1);
    const b = await createReservation(2);
    const repository = new PostgresGitHubConnectionReconciliationRepository();
    const cutoff = new Date(Date.now() - 60 * 60 * 1000);

    const [claimA, claimB] = await Promise.all([
      repository.claimStalePending({ olderThan: cutoff, limit: 1, leaseMs: 60_000 }),
      repository.claimStalePending({ olderThan: cutoff, limit: 1, leaseMs: 60_000 }),
    ]);
    assert.equal(claimA.items.length, 1);
    assert.equal(claimB.items.length, 1);
    assert.notEqual(claimA.items[0].organizationId + claimA.items[0].integrationId,
      claimB.items[0].organizationId + claimB.items[0].integrationId);
    assert.notEqual(claimA.claimToken, claimB.claimToken);

    // A live owner can renew its lease; renewal is recorded in the same
    // transaction as the lease extension.
    assert.equal(await repository.renewClaim(claimA.claimToken, 120_000), 1);
    assert.equal(await repository.renewClaim(randomUUID(), 120_000), 0);

    // Claiming updates updated_at. Staleness is anchored to created_at so a
    // lease must not make an old pending reservation disappear from inventory.
    const inventoryAfterClaim = await repository.listStalePending({
      olderThan: cutoff,
      limit: 10,
    });
    assert.equal(inventoryAfterClaim.length, 2);
    assert.ok(inventoryAfterClaim.some((item) => item.credentialReference === a.credentialReference));
    assert.ok(inventoryAfterClaim.some((item) => item.credentialReference === b.credentialReference));

    const released = await repository.releaseClaim(claimA.claimToken);
    assert.equal(released, 1);
    const next = await repository.claimStalePending({ olderThan: cutoff, limit: 1, leaseMs: 60_000 });
    assert.equal(next.items.length, 1);
    assert.equal(next.items[0].credentialReference, claimA.items[0].credentialReference);

    await a.pool.query(
      "UPDATE github_connection_reservations SET reconciliation_claim_token=COALESCE(reconciliation_claim_token, gen_random_uuid()), reconciliation_claimed_at=now()-interval '2 seconds', reconciliation_lease_expires_at=now()-interval '1 second' WHERE organization_id=$1 AND idempotency_key=$2",
      [a.organizationId, a.idempotencyKey],
    );
    const expiredOwner = await a.pool.query(
      "SELECT reconciliation_claim_token FROM github_connection_reservations WHERE organization_id=$1 AND idempotency_key=$2",
      [a.organizationId, a.idempotencyKey],
    );
    assert.ok(expiredOwner.rows[0].reconciliation_claim_token);
    assert.equal(await repository.renewClaim(String(expiredOwner.rows[0].reconciliation_claim_token), 60_000), 0);

    const recovered = await repository.claimStalePending({ olderThan: cutoff, limit: 1, leaseMs: 60_000 });
    assert.equal(recovered.items.length, 1);
    assert.equal(recovered.items[0].credentialReference, a.credentialReference);

    assert.equal(await repository.releaseClaim(recovered.claimToken), 1);
    const remainingReleaseCount =
      (await repository.releaseClaim(claimB.claimToken)) +
      (await repository.releaseClaim(next.claimToken));
    assert.equal(remainingReleaseCount, 1);

    for (const item of [a, b]) {
      const state = await item.pool.query(
        "SELECT reconciliation_claim_token, reconciliation_attempt_count FROM github_connection_reservations WHERE organization_id=$1 AND idempotency_key=$2",
        [item.organizationId, item.idempotencyKey],
      );
      assert.equal(state.rows[0].reconciliation_claim_token, null);
      assert.ok(Number(state.rows[0].reconciliation_attempt_count) >= 1);
    }

    const events = await a.pool.query(
      "SELECT event_type, count(*)::int AS count FROM github_reconciliation_audit_events WHERE reservation_id IN (SELECT id FROM github_connection_reservations WHERE organization_id IN ($1,$2)) GROUP BY event_type",
      [a.organizationId, b.organizationId],
    );
    const counts = new Map(events.rows.map((row) => [row.event_type, Number(row.count)]));
    assert.equal(counts.get("claim_acquired"), 3);
    assert.equal(counts.get("lease_reclaimed"), 1);
    assert.equal(counts.get("claim_released"), 3);
    assert.equal(counts.get("lease_renewed"), 1);

    const summary = await repository.getOperationalSummary({ since: new Date(Date.now() - 60_000) });
    assert.ok(summary.claimAcquired >= 3);
    assert.ok(summary.leaseReclaimed >= 1);
    assert.ok(summary.claimReleased >= 3);
    assert.ok(summary.leaseRenewed >= 1);
    assert.ok(summary.pendingReservations >= 2);
    assert.ok(summary.oldestPendingAt);
    assert.equal("credentialReference" in summary, false);
    assert.equal("installationId" in summary, false);

    // The audit ledger must reject mutation and truncation at the database
    // boundary, even when statements bypass the repository API.
    const auditId = events.rows.length
      ? (await a.pool.query(
          "SELECT id FROM github_reconciliation_audit_events WHERE reservation_id IN (SELECT id FROM github_connection_reservations WHERE organization_id IN ($1,$2)) LIMIT 1",
          [a.organizationId, b.organizationId],
        )).rows[0]?.id
      : null;
    assert.ok(auditId);
    await assert.rejects(
      () => a.pool.query("UPDATE github_reconciliation_audit_events SET attempt_count=attempt_count+1 WHERE id=$1", [auditId]),
      /append-only/,
    );
    await assert.rejects(
      () => a.pool.query("DELETE FROM github_reconciliation_audit_events WHERE id=$1", [auditId]),
      /append-only/,
    );
    await assert.rejects(
      () => a.pool.query("TRUNCATE github_reconciliation_audit_events"),
      /append-only/,
    );
  });

  it("revalidates live claim ownership and current integration state before retry planning", async () => {
    const { PostgresGitHubConnectionReconciliationRepository } = await import("../persistence/githubConnectionReconciliationRepository.js");
    const { classifyGitHubPendingReservation } = await import("../domain/githubConnectionReconciliation.js");
    const created = await createReservation(3);
    const repository = new PostgresGitHubConnectionReconciliationRepository();
    const claim = await repository.claimStalePending({
      olderThan: new Date(Date.now() - 60 * 60 * 1000),
      limit: 10,
      leaseMs: 60_000,
    });
    const claimedItem = claim.items.find((item) => item.integrationId === created.integrationId);
    assert.ok(claimedItem);

    const fresh = await repository.revalidateClaimedReservation({
      claimToken: claim.claimToken,
      integrationId: created.integrationId,
    });
    assert.ok(fresh);
    assert.equal(fresh.integrationStatus, "pending");
    assert.equal(fresh.currentIntegrationVersion, fresh.integrationVersion);
    assert.equal(classifyGitHubPendingReservation(fresh).disposition, "retryable");

    // Change the integration after the initial claim snapshot. Revalidation
    // must return current DB state, not the stale status captured at claim time.
    await created.pool.query(
      "UPDATE integrations SET status='connected', version=version+1, updated_at=now() WHERE id=$1",
      [created.integrationId],
    );
    const changed = await repository.revalidateClaimedReservation({
      claimToken: claim.claimToken,
      integrationId: created.integrationId,
    });
    assert.ok(changed);
    assert.equal(changed.integrationStatus, "connected");
    assert.equal(classifyGitHubPendingReservation(changed).disposition, "superseded");

    assert.equal(await repository.revalidateClaimedReservation({
      claimToken: randomUUID(),
      integrationId: created.integrationId,
    }), null);

    // A formerly valid owner must lose revalidation immediately after expiry,
    // even if no replacement worker has reclaimed the lease yet.
    await created.pool.query(
      `UPDATE github_connection_reservations
          SET reconciliation_claimed_at=now()-interval '2 seconds',
              reconciliation_lease_expires_at=now()-interval '1 second'
        WHERE integration_id=$1 AND reconciliation_claim_token=$2`,
      [created.integrationId, claim.claimToken],
    );
    assert.equal(await repository.revalidateClaimedReservation({
      claimToken: claim.claimToken,
      integrationId: created.integrationId,
    }), null);

    assert.equal(await repository.releaseClaim(claim.claimToken), claim.items.length);
  });

  it("validates bounded lease durations and claim tokens", async () => {
    const { PostgresGitHubConnectionReconciliationRepository } = await import("../persistence/githubConnectionReconciliationRepository.js");
    const repository = new PostgresGitHubConnectionReconciliationRepository();
    await assert.rejects(
      () => repository.claimStalePending({ olderThan: new Date(), leaseMs: 999 }),
      /lease must be between/,
    );
    await assert.rejects(() => repository.releaseClaim("not-a-uuid"), /claim token is required/);
    await assert.rejects(() => repository.getOperationalSummary({ since: new Date("invalid") }), /valid reconciliation cutoff/);
  });
});
