import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ConflictError, ValidationError } from "../domain/errors.js";
import { GitHubVaultWriteError } from "../domain/githubInstallationFinalization.js";
import {
  GitHubInstallationFinalizer,
  githubConnectionIdempotencyKey,
  type GitHubConnectionCommitInput,
  type GitHubConnectionCommitResult,
  type GitHubConnectionFinalizationStore,
  type GitHubConnectionReservation,
  type GitHubConnectionReservationInput,
  type GitHubInstallationCredentialVault,
} from "../domain/githubInstallationFinalization.js";
import type { GitHubInstallationCallbackResult } from "../domain/githubInstallationConnection.js";

const callback: GitHubInstallationCallbackResult = {
  organizationId: "org-1",
  integrationId: "integration-1",
  actorId: "user-1",
  integrationVersion: 3,
  installation: {
    installationId: "77",
    accountId: "900",
    accountLogin: "acme",
    accountType: "Organization",
  },
};

class MemoryFinalizationStore implements GitHubConnectionFinalizationStore {
  readonly reservations = new Map<string, GitHubConnectionReservation>();
  readonly commits: GitHubConnectionCommitInput[] = [];
  failCommit = false;

  async reserve(input: GitHubConnectionReservationInput): Promise<GitHubConnectionReservation> {
    const existing = this.reservations.get(input.idempotencyKey);
    if (existing) {
      if (existing.status === "pending") {
        const advanced = { ...existing, writeGeneration: existing.writeGeneration + 1 };
        this.reservations.set(input.idempotencyKey, advanced);
        return advanced;
      }
      return existing;
    }
    const reservation = {
      credentialReference: input.proposedCredentialReference,
      writeGeneration: 1,
      status: "pending" as const,
    };
    this.reservations.set(input.idempotencyKey, reservation);
    return reservation;
  }

  async commit(input: GitHubConnectionCommitInput): Promise<GitHubConnectionCommitResult> {
    if (this.failCommit) throw new Error("database unavailable");
    const current = this.reservations.get(input.idempotencyKey);
    if (current?.status === "connected") {
      return {
        status: "connected",
        accountId: current.accountId ?? "account-1",
        credentialReference: current.credentialReference,
        duplicate: true,
      };
    }
    assert.equal(current?.credentialReference, input.credentialReference);
    if (current?.writeGeneration !== input.writeGeneration) {
      throw new Error("GitHub credential write generation is stale");
    }
    this.commits.push(input);
    this.reservations.set(input.idempotencyKey, {
      credentialReference: input.credentialReference,
      writeGeneration: input.writeGeneration,
      status: "connected",
      accountId: "account-1",
    });
    return {
      status: "connected",
      accountId: "account-1",
      credentialReference: input.credentialReference,
      duplicate: false,
    };
  }
}

function fixture() {
  const store = new MemoryFinalizationStore();
  const writes: Array<{ reference: string; generation: number; value: string; expiresAt: Date }> = [];
  const vault: GitHubInstallationCredentialVault = {
    put: async (reference, generation, value, expiresAt) => {
      writes.push({ reference, generation, value, expiresAt });
    },
  };
  let tokenCalls = 0;
  const tokenIssuer = {
    createInstallationToken: async () => {
      tokenCalls++;
      return {
        value: `installation-token-${tokenCalls}`,
        expiresAt: new Date("2027-01-01T01:00:00.000Z"),
        permissions: { contents: "read" },
      };
    },
  };
  let referenceCalls = 0;
  const finalizer = new GitHubInstallationFinalizer(
    store,
    vault,
    tokenIssuer,
    () => `vaultref:fixture:${++referenceCalls}`,
    () => Date.parse("2027-01-01T00:00:00.000Z"),
  );
  return { store, writes, finalizer, tokenCalls: () => tokenCalls, referenceCalls: () => referenceCalls };
}

describe("GitHub installation credential handoff", () => {
  it("stores the installation token in the injected vault and persists only its reference", async () => {
    const f = fixture();
    const result = await f.finalizer.finalize(callback);
    assert.equal(result.status, "connected");
    assert.equal(result.accountId, "account-1");
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].value, "installation-token-1");
    assert.equal(f.writes[0].generation, 1);
    assert.equal(f.store.commits[0].credentialReference, f.writes[0].reference);
    assert.equal(JSON.stringify(f.store.commits[0]).includes("installation-token-1"), false);
    assert.equal(JSON.stringify(result).includes("installation-token-1"), false);
  });

  it("uses a stable idempotency key for the same tenant, integration version and installation", () => {
    const first = githubConnectionIdempotencyKey({
      organizationId: "org-1", integrationId: "integration-1",
      integrationVersion: 3, installationId: "77",
    });
    const same = githubConnectionIdempotencyKey({
      organizationId: "org-1", integrationId: "integration-1",
      integrationVersion: 3, installationId: "77",
    });
    const changed = githubConnectionIdempotencyKey({
      organizationId: "org-1", integrationId: "integration-1",
      integrationVersion: 4, installationId: "77",
    });
    assert.equal(first, same);
    assert.notEqual(first, changed);
  });

  it("returns an existing connected reservation without issuing another token", async () => {
    const f = fixture();
    await f.finalizer.finalize(callback);
    const replay = await f.finalizer.finalize(callback);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.credentialReference, "vaultref:fixture:1");
    assert.equal(f.tokenCalls(), 1);
    assert.equal(f.writes.length, 1);
  });

  it("keeps the reservation and reference for a safe retry after database failure", async () => {
    const f = fixture();
    f.store.failCommit = true;
    await assert.rejects(() => f.finalizer.finalize(callback), /database unavailable/);
    assert.equal(f.writes.length, 1);
    const firstReference = f.writes[0].reference;
    f.store.failCommit = false;
    const result = await f.finalizer.finalize(callback);
    assert.equal(result.credentialReference, firstReference);
    assert.equal(f.writes.length, 2);
    assert.equal(f.writes[1].reference, firstReference);
    assert.equal(f.writes[1].generation, 2);
    assert.equal(f.store.commits.length, 1);
  });

  it("recovers when the database commit succeeds but its response is lost", async () => {
    const f = fixture();
    const commit = f.store.commit.bind(f.store);
    f.store.commit = async (input) => {
      await commit(input);
      throw new Error("database response lost");
    };

    await assert.rejects(() => f.finalizer.finalize(callback), /database response lost/);
    assert.equal(f.store.reservations.values().next().value?.status, "connected");
    assert.equal(f.writes.length, 1);
    assert.equal(f.tokenCalls(), 1);

    f.store.commit = commit;
    const replay = await f.finalizer.finalize(callback);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.credentialReference, f.writes[0].reference);
    assert.equal(f.writes.length, 1);
    assert.equal(f.tokenCalls(), 1);
  });

  it("does not commit when vault storage fails", async () => {
    const f = fixture();
    const failingVault: GitHubInstallationCredentialVault = {
      put: async () => { throw new Error("vault unavailable"); },
    };
    const finalizer = new GitHubInstallationFinalizer(
      f.store, failingVault,
      { createInstallationToken: async () => ({
        value: "token", expiresAt: new Date("2027-01-01T01:00:00.000Z"), permissions: {},
      }) },
      () => "vaultref:failure",
      () => Date.parse("2027-01-01T00:00:00.000Z"),
    );
    await assert.rejects(() => finalizer.finalize(callback), /vault unavailable/);
    assert.equal(f.store.commits.length, 0);
  });

  it("does not commit an ambiguous vault write and safely retries with a newer generation", async () => {
    const f = fixture();
    let highestGeneration = 0;
    let storedValue = "";
    let firstWrite = true;
    const ambiguousVault: GitHubInstallationCredentialVault = {
      put: async (_reference, generation, value) => {
        if (generation < highestGeneration) {
          throw new GitHubVaultWriteError("rejected");
        }
        if (generation === highestGeneration && storedValue !== value) {
          throw new GitHubVaultWriteError("rejected");
        }
        highestGeneration = generation;
        storedValue = value;
        if (firstWrite) {
          firstWrite = false;
          throw new GitHubVaultWriteError("unknown");
        }
      },
    };
    let tokenNumber = 0;
    const finalizer = new GitHubInstallationFinalizer(
      f.store,
      ambiguousVault,
      {
        createInstallationToken: async () => ({
          value: `ambiguous-token-${++tokenNumber}`,
          expiresAt: new Date("2027-01-01T01:00:00.000Z"),
          permissions: { contents: "read" },
        }),
      },
      () => "vaultref:ambiguous-write",
      () => Date.parse("2027-01-01T00:00:00.000Z"),
    );

    await assert.rejects(
      () => finalizer.finalize(callback),
      (error: unknown) => error instanceof GitHubVaultWriteError && error.outcome === "unknown",
    );
    assert.equal(f.store.commits.length, 0);
    assert.equal(highestGeneration, 1);
    assert.equal(storedValue, "ambiguous-token-1");

    const result = await finalizer.finalize(callback);
    assert.equal(result.status, "connected");
    assert.equal(f.store.commits.length, 1);
    assert.equal(f.store.commits[0].writeGeneration, 2);
    assert.equal(highestGeneration, 2);
    assert.equal(storedValue, "ambiguous-token-2");
  });

  it("rejects invalid token expiry before vault or database writes", async () => {
    const f = fixture();
    const finalizer = new GitHubInstallationFinalizer(
      f.store, { put: async () => { throw new Error("must not write"); } },
      { createInstallationToken: async () => ({
        value: "token", expiresAt: new Date("2020-01-01T00:00:00.000Z"), permissions: {},
      }) },
      () => "vaultref:expired",
      () => Date.parse("2027-01-01T00:00:00.000Z"),
    );
    await assert.rejects(() => finalizer.finalize(callback), ConflictError);
    assert.equal(f.store.commits.length, 0);
  });

  it("rejects a delayed stale vault write after a newer finalizer wins", async () => {
    const store = new MemoryFinalizationStore();
    let signalFirstPut: () => void = () => {};
    let releaseFirstPut: () => void = () => {};
    const firstPutEntered = new Promise<void>((resolve) => { signalFirstPut = resolve; });
    const firstPutGate = new Promise<void>((resolve) => { releaseFirstPut = resolve; });
    let highestGeneration = 0;
    let storedValue = "";
    const vault: GitHubInstallationCredentialVault = {
      put: async (_reference, generation, value) => {
        if (generation === 1) {
          signalFirstPut();
          await firstPutGate;
        }
        if (generation < highestGeneration) {
          throw new Error("stale vault write generation");
        }
        if (generation === highestGeneration && storedValue !== value) {
          throw new Error("conflicting payload for vault write generation");
        }
        highestGeneration = generation;
        storedValue = value;
      },
    };
    let tokenNumber = 0;
    const tokenIssuer = {
      createInstallationToken: async () => ({
        value: `fenced-token-${++tokenNumber}`,
        expiresAt: new Date("2027-01-01T01:00:00.000Z"),
        permissions: { contents: "read" },
      }),
    };
    const createFinalizer = () => new GitHubInstallationFinalizer(
      store, vault, tokenIssuer, () => "vaultref:fenced-race",
      () => Date.parse("2027-01-01T00:00:00.000Z"),
    );

    const staleAttempt = createFinalizer().finalize(callback);
    await firstPutEntered;
    const winningAttempt = await createFinalizer().finalize(callback);
    assert.equal(winningAttempt.duplicate, false);
    assert.equal(highestGeneration, 2);
    assert.equal(storedValue, "fenced-token-2");

    releaseFirstPut();
    await assert.rejects(() => staleAttempt, /stale vault write generation/);
    assert.equal(storedValue, "fenced-token-2");
    assert.equal(store.commits.length, 1);
    assert.equal(store.commits[0].writeGeneration, 2);
  });

  it("rejects incomplete validated installation identity", async () => {
    const f = fixture();
    const invalid = {
      ...callback,
      installation: { ...callback.installation, accountId: "" },
    };
    await assert.rejects(() => f.finalizer.finalize(invalid), ValidationError);
    assert.equal(f.referenceCalls(), 0);
  });
});
