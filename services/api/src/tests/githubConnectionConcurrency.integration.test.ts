// PostgreSQL concurrency tests for GitHub installation finalization idempotency.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const hasDb = !!process.env.DATABASE_URL;

describe("GitHub connection finalization concurrency (PostgreSQL)", { skip: !hasDb } as never, () => {
  before(async () => {
    const { migrateUp } = await import("../persistence/migrate.js");
    await migrateUp(process.env.DATABASE_URL as string);
  });

  it("serializes concurrent reservations and commits to one account, credential, audit, and event", async () => {
    const { OrganizationRepository } = await import("../persistence/tenancyRepositories.js");
    const { integrationService } = await import("../domain/integrationService.js");
    const { PostgresGitHubConnectionFinalizationStore } = await import("../persistence/githubConnectionFinalizationStore.js");
    const { getPool } = await import("../persistence/db.js");
    const pool = getPool();
    const suffix = randomUUID().replace(/-/g, "");
    const org = await new OrganizationRepository().create("GitHub concurrency " + suffix, "gh-race-" + suffix);
    const ctx = {
      organizationId: org.id,
      actorId: "github-concurrency-test-actor",
      principalType: "human" as const,
      correlationId: "github-concurrency-" + suffix,
    };
    const integration = await integrationService.create(ctx as never, "github", {}) as { id: string; version: number };
    const installationId = "87654321";
    const idempotencyKey = createHash("sha256")
      .update(JSON.stringify([ctx.organizationId, integration.id, integration.version, installationId]))
      .digest("hex");
    const credentialReference = "vaultref:github:concurrency:" + suffix;
    const input = {
      idempotencyKey,
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      integrationId: integration.id,
      integrationVersion: integration.version,
      installationId,
      proposedCredentialReference: credentialReference,
    };
    const store = new PostgresGitHubConnectionFinalizationStore();

    const reservations = await Promise.all([
      store.reserve(input),
      store.reserve({ ...input, proposedCredentialReference: "vaultref:ignored:" + suffix }),
    ]);
    assert.equal(reservations[0].credentialReference, credentialReference);
    assert.equal(reservations[1].credentialReference, credentialReference);
    assert.equal(reservations[0].status, "pending");
    assert.equal(reservations[1].status, "pending");
    assert.deepEqual(reservations.map((reservation) => reservation.writeGeneration).sort(), [1, 2]);
    const winningWriteGeneration = Math.max(...reservations.map((reservation) => reservation.writeGeneration));

    // A successful finalization must retire any outstanding reconciliation lease.
    const reconciliationClaimToken = randomUUID();
    await pool.query(
      `UPDATE github_connection_reservations
          SET reconciliation_claim_token=$3,
              reconciliation_claimed_at=now(),
              reconciliation_lease_expires_at=now()+interval '1 minute'
        WHERE organization_id=$1 AND idempotency_key=$2`,
      [ctx.organizationId, idempotencyKey, reconciliationClaimToken],
    );

    const commitInput = {
      idempotencyKey,
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      integrationId: integration.id,
      integrationVersion: integration.version,
      installation: {
        installationId,
        accountId: "987654321",
        accountLogin: "udehlabs-concurrency-test",
        accountType: "Organization",
      },
      credentialReference,
      writeGeneration: winningWriteGeneration,
      credentialExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      permissions: { contents: "read", metadata: "read" },
    };
    const results = await Promise.all([
      store.commit(commitInput),
      store.commit(commitInput),
    ]);

    assert.deepEqual(results.map((result) => result.duplicate).sort(), [false, true]);
    assert.equal(results[0].accountId, results[1].accountId);
    assert.equal(results[0].credentialReference, credentialReference);
    assert.equal(results[1].credentialReference, credentialReference);

    const accounts = await pool.query(
      "SELECT id FROM external_accounts WHERE integration_id=$1 AND provider='github'",
      [integration.id],
    );
    const credentials = await pool.query(
      "SELECT id, credential_reference FROM integration_credentials WHERE integration_id=$1 AND provider='github'",
      [integration.id],
    );
    const reservationsAfter = await pool.query(
      "SELECT status, external_account_id, reconciliation_claim_token, reconciliation_claimed_at, reconciliation_lease_expires_at FROM github_connection_reservations WHERE organization_id=$1 AND idempotency_key=$2",
      [ctx.organizationId, idempotencyKey],
    );
    const audits = await pool.query(
      "SELECT id FROM audit_events WHERE organization_id=$1 AND target_id=$2 AND action='integration.connected'",
      [ctx.organizationId, integration.id],
    );
    const events = await pool.query(
      "SELECT id FROM domain_events WHERE organization_id=$1 AND event_type='integration.connected' AND aggregate_id=$2",
      [ctx.organizationId, integration.id],
    );
    const outbox = await pool.query(
      "SELECT id FROM outbox_events WHERE event_id=$1",
      [events.rows[0]?.id],
    );

    assert.equal(accounts.rowCount, 1);
    assert.equal(credentials.rowCount, 1);
    assert.equal(credentials.rows[0].credential_reference, credentialReference);
    assert.equal(reservationsAfter.rowCount, 1);
    assert.equal(reservationsAfter.rows[0].status, "connected");
    assert.equal(String(reservationsAfter.rows[0].external_account_id), results[0].accountId);
    assert.equal(reservationsAfter.rows[0].reconciliation_claim_token, null);
    assert.equal(reservationsAfter.rows[0].reconciliation_claimed_at, null);
    assert.equal(reservationsAfter.rows[0].reconciliation_lease_expires_at, null);
    assert.equal(audits.rowCount, 1);
    assert.equal(events.rowCount, 1);
    assert.equal(outbox.rowCount, 1);
  });
});
