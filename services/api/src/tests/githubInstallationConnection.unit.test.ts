import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ConflictError, ValidationError } from "../domain/errors.js";
import { GitHubInstallationConnectionService } from "../domain/githubInstallationConnection.js";
import type { TenantContext } from "../domain/tenancy.js";
import type { GitHubInstallationStateRecord, GitHubInstallationStateStore } from "../persistence/githubInstallationStateRepository.js";

const STATE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_123456789";

class MemoryStateStore implements GitHubInstallationStateStore {
  readonly rows = new Map<string, { record: GitHubInstallationStateRecord; expiresAt: Date; consumed: boolean }>();
  async create(hash: string, record: GitHubInstallationStateRecord, expiresAt: Date) {
    if (this.rows.has(hash)) throw new Error("duplicate state hash");
    this.rows.set(hash, { record, expiresAt, consumed: false });
  }
  async consume(hash: string, now: Date) {
    const row = this.rows.get(hash);
    if (!row || row.consumed || row.expiresAt <= now) return null;
    row.consumed = true;
    return row.record;
  }
}

function fixture(options: {
  integration?: Record<string, unknown>;
  validate?: (id: string) => Promise<{ installationId: string; accountId: string; accountLogin: string; accountType: string }>;
  now?: () => number;
} = {}) {
  const states = new MemoryStateStore();
  const integration = options.integration ?? { id: "integration-1", kind: "github", status: "pending", version: 3 };
  const integrations = { find: async () => integration };
  const appClient = {
    validateInstallation: options.validate ?? (async (id: string) => ({
      installationId: id, accountId: "900", accountLogin: "acme", accountType: "Organization",
    })),
  };
  const service = new GitHubInstallationConnectionService(
    states,
    appClient,
    integrations as never,
    options.now ?? (() => Date.parse("2027-01-01T00:00:00.000Z")),
    () => STATE,
  );
  const ctx: TenantContext = { organizationId: "org-1", actorId: "user-1", principalType: "human", correlationId: "cid-1" };
  return { states, service, ctx };
}

describe("GitHub installation callback state", () => {
  it("creates random-format state bound to tenant, actor, integration and version", async () => {
    const f = fixture();
    const result = await f.service.begin(f.ctx, "integration-1", 3);
    assert.equal(result.state, STATE);
    assert.equal(Date.parse(result.expiresAt), Date.parse("2027-01-01T00:10:00.000Z"));
    const [stored] = [...f.states.rows.values()];
    assert.equal(stored.record.organizationId, "org-1");
    assert.equal(stored.record.actorId, "user-1");
    assert.equal(stored.record.integrationId, "integration-1");
    assert.equal(stored.record.integrationVersion, 3);
    assert.equal([...f.states.rows.keys()][0].includes(STATE), false, "raw state is not persisted");
  });

  it("rejects non-GitHub, non-pending, or stale integration at start", async () => {
    const nonGithub = fixture({ integration: { kind: "gitlab", status: "pending", version: 3 } });
    await assert.rejects(() => nonGithub.service.begin(nonGithub.ctx, "integration-1", 3), ConflictError);
    const active = fixture({ integration: { kind: "github", status: "active", version: 3 } });
    await assert.rejects(() => active.service.begin(active.ctx, "integration-1", 3), ConflictError);
    await assert.rejects(() => active.service.begin(active.ctx, "integration-1", 2), ConflictError);
  });

  it("requires authenticated tenant and actor context", async () => {
    const f = fixture();
    await assert.rejects(() => f.service.begin({ ...f.ctx, actorId: undefined }, "integration-1", 3), ValidationError);
  });

  it("validates callback installation and returns the original binding", async () => {
    const f = fixture();
    await f.service.begin(f.ctx, "integration-1", 3);
    const result = await f.service.complete(STATE, "77");
    assert.equal(result.organizationId, "org-1");
    assert.equal(result.actorId, "user-1");
    assert.equal(result.integrationId, "integration-1");
    assert.equal(result.installation.accountLogin, "acme");
  });

  it("rejects replay and concurrent second consumption", async () => {
    const f = fixture();
    await f.service.begin(f.ctx, "integration-1", 3);
    const results = await Promise.allSettled([
      f.service.complete(STATE, "77"),
      f.service.complete(STATE, "77"),
    ]);
    assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(results.filter((x) => x.status === "rejected").length, 1);
  });

  it("rejects expired and unknown state", async () => {
    let now = Date.parse("2027-01-01T00:00:00.000Z");
    const f = fixture({ now: () => now });
    await f.service.begin(f.ctx, "integration-1", 3);
    now += 10 * 60 * 1000;
    await assert.rejects(() => f.service.complete(STATE, "77"), ConflictError);
    await assert.rejects(() => f.service.complete("x".repeat(43), "77"), ConflictError);
  });

  it("consumes state before App validation and cannot replay after provider failure", async () => {
    const f = fixture({ validate: async () => { throw new Error("provider unavailable"); } });
    await f.service.begin(f.ctx, "integration-1", 3);
    await assert.rejects(() => f.service.complete(STATE, "77"), /provider unavailable/);
    await assert.rejects(() => f.service.complete(STATE, "77"), ConflictError);
  });

  it("rejects callback if integration changed after start", async () => {
    const integration = { id: "integration-1", kind: "github", status: "pending", version: 3 };
    const f = fixture({ integration });
    await f.service.begin(f.ctx, "integration-1", 3);
    integration.version = 4;
    await assert.rejects(() => f.service.complete(STATE, "77"), ConflictError);
  });

  it("rejects malformed installation identifiers before consuming state", async () => {
    const f = fixture();
    await f.service.begin(f.ctx, "integration-1", 3);
    await assert.rejects(() => f.service.complete(STATE, "../77"), ValidationError);
    assert.equal([...f.states.rows.values()][0].consumed, false);
  });
});
