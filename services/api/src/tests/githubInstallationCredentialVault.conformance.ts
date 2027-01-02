import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { GitHubInstallationCredentialVault } from "../domain/githubInstallationFinalization.js";

/**
 * Test-only observation surface. Production vault APIs must not expose read()
 * merely to satisfy this suite; adapter tests should inspect their isolated
 * test backend or use an approved test-only administrative probe.
 */
export interface GitHubVaultConformanceSnapshot {
  generation: number;
  value: string;
  expiresAt: Date;
}

export interface GitHubVaultConformanceHarness {
  vault: GitHubInstallationCredentialVault;
  inspect(reference: string): Promise<GitHubVaultConformanceSnapshot | null>;
  /** Reopen a new adapter instance over the same durable test backing store. */
  reopen(): Promise<GitHubVaultConformanceHarness>;
}

export type GitHubVaultConformanceFactory =
  () => Promise<GitHubVaultConformanceHarness> | GitHubVaultConformanceHarness;

/**
 * Register this suite inside each concrete adapter's test file. The factory
 * must create an isolated namespace and reopen() must create a fresh adapter
 * instance over the same backing store, not return the original instance.
 */
export function registerGitHubInstallationCredentialVaultConformance(
  label: string,
  createHarness: GitHubVaultConformanceFactory,
): void {
  describe(`GitHub installation credential vault conformance: ${label}`, () => {
    it("stores the supplied generation and exact payload", async () => {
      const harness = await createHarness();
      const expiresAt = new Date("2027-02-01T00:00:00.000Z");
      await harness.vault.put("vaultref:conformance:one", 1, "test-credential-one", expiresAt);
      assert.deepEqual(await harness.inspect("vaultref:conformance:one"), {
        generation: 1,
        value: "test-credential-one",
        expiresAt,
      });
    });

    it("treats an exact same-generation retry as idempotent", async () => {
      const harness = await createHarness();
      const expiresAt = new Date("2027-02-01T00:00:00.000Z");
      await harness.vault.put("vaultref:conformance:retry", 4, "same-test-payload", expiresAt);
      await harness.vault.put("vaultref:conformance:retry", 4, "same-test-payload", expiresAt);
      assert.deepEqual(await harness.inspect("vaultref:conformance:retry"), {
        generation: 4,
        value: "same-test-payload",
        expiresAt,
      });
    });

    it("rejects a different payload reusing the current generation", async () => {
      const harness = await createHarness();
      const expiresAt = new Date("2027-02-01T00:00:00.000Z");
      await harness.vault.put("vaultref:conformance:conflict", 2, "original-test-payload", expiresAt);
      await assert.rejects(
        () => harness.vault.put("vaultref:conformance:conflict", 2, "conflicting-test-payload", expiresAt),
      );
      assert.deepEqual(await harness.inspect("vaultref:conformance:conflict"), {
        generation: 2,
        value: "original-test-payload",
        expiresAt,
      });
    });

    it("rejects an expiry change when the generation and value are unchanged", async () => {
      const harness = await createHarness();
      await harness.vault.put(
        "vaultref:conformance:expiry",
        2,
        "same-test-payload",
        new Date("2027-02-01T00:00:00.000Z"),
      );
      await assert.rejects(() => harness.vault.put(
        "vaultref:conformance:expiry",
        2,
        "same-test-payload",
        new Date("2027-02-02T00:00:00.000Z"),
      ));
    });

    it("rejects stale generations without changing the newer value", async () => {
      const harness = await createHarness();
      const expiresAt = new Date("2027-02-01T00:00:00.000Z");
      await harness.vault.put("vaultref:conformance:stale", 8, "newer-test-payload", expiresAt);
      await assert.rejects(
        () => harness.vault.put("vaultref:conformance:stale", 7, "stale-test-payload", expiresAt),
      );
      assert.deepEqual(await harness.inspect("vaultref:conformance:stale"), {
        generation: 8,
        value: "newer-test-payload",
        expiresAt,
      });
    });

    it("rejects non-positive, fractional, or unsafe generations", async () => {
      const harness = await createHarness();
      const expiresAt = new Date("2027-02-01T00:00:00.000Z");
      for (const generation of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
        await assert.rejects(
          () => harness.vault.put("vaultref:conformance:invalid-generation", generation, "test-payload", expiresAt),
        );
      }
      assert.equal(await harness.inspect("vaultref:conformance:invalid-generation"), null);
    });

    it("preserves generation and payload across a fresh adapter instance", async () => {
      const harness = await createHarness();
      const expiresAt = new Date("2027-02-01T00:00:00.000Z");
      await harness.vault.put("vaultref:conformance:restart", 11, "durable-test-payload", expiresAt);
      const reopened = await harness.reopen();
      assert.notEqual(reopened.vault, harness.vault, "reopen must construct a fresh adapter instance");
      assert.deepEqual(await reopened.inspect("vaultref:conformance:restart"), {
        generation: 11,
        value: "durable-test-payload",
        expiresAt,
      });
      await assert.rejects(
        () => reopened.vault.put(
          "vaultref:conformance:restart",
          10,
          "pre-restart-stale-payload",
          expiresAt,
        ),
      );
    });
  });
}
