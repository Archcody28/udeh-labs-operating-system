import {
  registerGitHubInstallationCredentialVaultConformance,
  type GitHubVaultConformanceHarness,
  type GitHubVaultConformanceSnapshot,
} from "./githubInstallationCredentialVault.conformance.js";
import type { GitHubInstallationCredentialVault } from "../domain/githubInstallationFinalization.js";

class DeterministicFencedVault implements GitHubInstallationCredentialVault {
  constructor(
    private readonly values: Map<string, GitHubVaultConformanceSnapshot>,
  ) {}

  async put(reference: string, generation: number, value: string, expiresAt: Date): Promise<void> {
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new Error("invalid fencing generation");
    }
    const current = this.values.get(reference);
    if (current && generation < current.generation) {
      throw new Error("stale vault write generation");
    }
    if (current && generation === current.generation) {
      if (current.value !== value || current.expiresAt.getTime() !== expiresAt.getTime()) {
        throw new Error("conflicting payload for vault write generation");
      }
      return;
    }
    this.values.set(reference, {
      generation,
      value,
      expiresAt: new Date(expiresAt.getTime()),
    });
  }
}

function createHarness(values = new Map<string, GitHubVaultConformanceSnapshot>()): GitHubVaultConformanceHarness {
  const vault = new DeterministicFencedVault(values);
  return {
    vault,
    inspect: async (reference) => {
      const stored = values.get(reference);
      return stored
        ? { ...stored, expiresAt: new Date(stored.expiresAt.getTime()) }
        : null;
    },
    reopen: async () => createHarness(values),
  };
}

// This exercises the reusable contract runner against a deterministic adapter.
// Concrete production adapters must register the same suite against their
// isolated provider test account and durable backing store.
registerGitHubInstallationCredentialVaultConformance(
  "deterministic reference adapter",
  () => createHarness(),
);
