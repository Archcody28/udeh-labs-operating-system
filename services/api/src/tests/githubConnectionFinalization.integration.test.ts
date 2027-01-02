// PostgreSQL integration tests for the durable GitHub installation finalizer.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

const hasDb = !!process.env.DATABASE_URL;
describe("GitHub connection finalization PostgreSQL store", { skip: !hasDb } as never, () => {
  before(async () => {
    const { migrateUp } = await import("../persistence/migrate.js");
    await migrateUp(process.env.DATABASE_URL as string);
  });

  async function setup() {
    const { OrganizationRepository } = await import("../persistence/tenancyRepositories.js");
    const { integrationService } = await import("../domain/integrationService.js");
    const { getPool } = await import("../persistence/db.js");
    const suffix = Date.now().toString(36) + Math.floor(Math.random() * 1e8).toString(36);
    const org = await new OrganizationRepository().create("GitHub finalization " + suffix, "gh-final-" + suffix);
    const ctx = {
      organizationId: org.id,
      actorId: "github-finalizer-test-actor",
      principalType: "human" as const,
      correlationId: "github-finalizer-" + suffix,
    };
    const integration = await integrationService.create(ctx as never, "github", {}) as { id: string; version: number };
    return { ctx, integration, pool: getPool() };
  }

  function reservationInput(ctx: { organizationId: string; actorId: string }, integration: { id: string; version: number }, installationId: string) {
    return {
      idempotencyKey: "a".repeat(40) + installationId.padStart(24, "0").slice(-24),
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      integrationId: integration.id,
      integrationVersion: integration.version,
      installationId,
      proposedCredentialReference: "vaultref:github:test:" + integration.id,
    };
  }

  function commitInput(input: ReturnType<typeof reservationInput>) {
    return {
      idempotencyKey: input.idempotencyKey,
      organizationId: input.organizationId,
      actorId: input.actorId,
      integrationId: input.integrationId,
      integrationVersion: input.integrationVersion,
      installation: {
        installationId: input.installationId,
        accountId: "987654",
        accountLogin: "udehlabs-test",
        accountType: "Organization",
      },
      credentialReference: input.proposedCredentialReference,
      writeGeneration: 1,
      credentialExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      permissions: { contents: "read", metadata: "read" },
    };
  }

  it("reserves idempotently and atomically connects account, credential reference, audit, and outbox", async () => {
    const { ctx, integration, pool } = await setup();
    const { PostgresGitHubConnectionFinalizationStore } = await import("../persistence/githubConnectionFinalizationStore.js");
    const store = new PostgresGitHubConnectionFinalizationStore();
    const input = reservationInput(ctx, integration, "123456");
    const first = await store.reserve(input);
    const second = await store.reserve({ ...input, proposedCredentialReference: "vaultref:ignored-on-replay" });
    assert.equal(first.status, "pending");
    assert.equal(second.credentialReference, first.credentialReference);
    assert.equal(first.writeGeneration, 1);
    assert.equal(second.writeGeneration, 2);

    await assert.rejects(
      () => store.commit({ ...commitInput(input), writeGeneration: first.writeGeneration }),
      /credential write generation is stale/,
    );
    const committed = await store.commit({ ...commitInput(input), writeGeneration: second.writeGeneration });
    assert.equal(committed.status, "connected");
    assert.equal(committed.duplicate, false);
    assert.equal(committed.credentialReference, input.proposedCredentialReference);

    const replay = await store.reserve(input);
    assert.equal(replay.status, "connected");
    assert.equal(replay.accountId, committed.accountId);
    const duplicateCommit = await store.commit({ ...commitInput(input), writeGeneration: second.writeGeneration });
    assert.equal(duplicateCommit.duplicate, true);
    assert.equal(duplicateCommit.accountId, committed.accountId);

    const state = await pool.query("SELECT status, version FROM integrations WHERE id=$1", [integration.id]);
    assert.equal(state.rows[0].status, "connected");
    assert.equal(Number(state.rows[0].version), integration.version + 1);
    const accounts = await pool.query("SELECT id FROM external_accounts WHERE integration_id=$1 AND provider='github'", [integration.id]);
    assert.equal(accounts.rowCount, 1);
    const credentials = await pool.query(
      "SELECT credential_reference FROM integration_credentials WHERE integration_id=$1 AND provider='github'",
      [integration.id],
    );
    assert.equal(credentials.rowCount, 1);
    assert.equal(credentials.rows[0].credential_reference, input.proposedCredentialReference);
    const reservation = await pool.query(
      "SELECT status, external_account_id FROM github_connection_reservations WHERE organization_id=$1 AND idempotency_key=$2",
      [ctx.organizationId, input.idempotencyKey],
    );
    assert.equal(reservation.rows[0].status, "connected");
    assert.equal(String(reservation.rows[0].external_account_id), committed.accountId);
    const event = await pool.query(
      "SELECT id FROM domain_events WHERE organization_id=$1 AND event_type='integration.connected' AND aggregate_id=$2",
      [ctx.organizationId, integration.id],
    );
    assert.equal(event.rowCount, 1);
    const outbox = await pool.query("SELECT id FROM outbox_events WHERE event_id=$1", [event.rows[0].id]);
    assert.equal(outbox.rowCount, 1);
    const audit = await pool.query(
      "SELECT action, metadata FROM audit_events WHERE organization_id=$1 AND target_id=$2 AND action='integration.connected'",
      [ctx.organizationId, integration.id],
    );
    assert.equal(audit.rowCount, 1);
    assert.equal(JSON.stringify(audit.rows[0].metadata).includes("token-value"), false);
  });

  it("rolls back every finalization write when the optimistic integration version is stale", async () => {
    const { ctx, integration, pool } = await setup();
    const { PostgresGitHubConnectionFinalizationStore } = await import("../persistence/githubConnectionFinalizationStore.js");
    const store = new PostgresGitHubConnectionFinalizationStore();
    const input = reservationInput(ctx, integration, "234567");
    await store.reserve(input);
    await pool.query("UPDATE integrations SET version=version+1 WHERE id=$1", [integration.id]);

    await assert.rejects(() => store.commit(commitInput(input)), /no longer pending/);
    const account = await pool.query("SELECT id FROM external_accounts WHERE integration_id=$1", [integration.id]);
    const credential = await pool.query("SELECT id FROM integration_credentials WHERE integration_id=$1", [integration.id]);
    const reservation = await pool.query(
      "SELECT status FROM github_connection_reservations WHERE organization_id=$1 AND idempotency_key=$2",
      [ctx.organizationId, input.idempotencyKey],
    );
    assert.equal(account.rowCount, 0);
    assert.equal(credential.rowCount, 0);
    assert.equal(reservation.rows[0].status, "pending");
  });

  it("keeps reservation and external-account identities tenant-scoped", async () => {
    const a = await setup();
    const b = await setup();
    const { PostgresGitHubConnectionFinalizationStore } = await import("../persistence/githubConnectionFinalizationStore.js");
    const store = new PostgresGitHubConnectionFinalizationStore();
    const inputA = reservationInput(a.ctx, a.integration, "345678");
    const inputB = { ...reservationInput(b.ctx, b.integration, "345678"), idempotencyKey: inputA.idempotencyKey };
    await store.reserve(inputA);
    await store.reserve(inputB);
    const rows = await a.pool.query(
      "SELECT organization_id FROM github_connection_reservations WHERE idempotency_key=$1 ORDER BY organization_id",
      [inputA.idempotencyKey],
    );
    assert.equal(rows.rowCount, 2);
  });
});
