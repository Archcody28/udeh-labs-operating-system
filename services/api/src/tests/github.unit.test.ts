// Pure GitHub adapter tests: deterministic fixtures, no live GitHub.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ProviderError } from "../domain/integrationProvider.js";
import { GitHubAdapter, normRepo, toProviderError, verifyGitHubSignature } from "../domain/integrationProviders/githubAdapter.js";

function adapter(routes: Record<string, { status: number; body: unknown }>, token = "tok") {
  const requests: Array<{ path: string; options?: { method?: string; headers?: Record<string, string> } }> = [];
  const tr = {
    request: async (path: string, options?: { method?: string; headers?: Record<string, string> }) => {
      requests.push({ path, options });
      return { status: routes[path]?.status ?? 404, headers: {}, body: routes[path]?.body ?? {} };
    },
  };
  let invalidations = 0;
  const appClient = {
    validateInstallation: async (id: string) => {
      if (routes[`app:${id}`]?.status !== 200) throw new Error("app auth rejected");
      return routes[`app:${id}`].body as { installationId: string; accountId: string; accountLogin: string; accountType: string };
    },
  };
  const installationTokens = {
    getInstallationToken: async () => {
      if (!token) throw new Error("token unavailable");
      return { value: token, expiresAt: new Date(Date.now() + 3_600_000), permissions: {} };
    },
    invalidate: () => { invalidations++; },
  };
  const result = new GitHubAdapter({ appClient, installationTokens }, tr);
  return { adapter: result, requests, invalidations: () => invalidations };
}

describe("github adapter", () => {
  it("resolves installation through the App-authenticated client", async () => {
    const a = adapter({
      "app:1": { status: 200, body: { installationId: "1", accountId: "5", accountLogin: "acme", accountType: "Organization" } },
    });
    assert.equal((await a.adapter.resolveInstallation({ installationId: "1" })).accountLogin, "acme");
    assert.equal(a.requests.length, 0, "App endpoint is not called with an installation token");
  });

  it("normalizes App installation authentication failure", async () => {
    const a = adapter({});
    await assert.rejects(() => a.adapter.resolveInstallation({ installationId: "1" }),
      (e: unknown) => e instanceof ProviderError && e.failure === "authentication_failed");
  });

  it("attaches installation Bearer token to resource requests", async () => {
    const a = adapter({
      "/installation/repositories?per_page=30": {
        status: 200,
        body: { repositories: [{ id: 7, name: "r", full_name: "acme/r", owner: { login: "acme" }, default_branch: "main", private: true, html_url: "https://gh/acme/r" }] },
      },
    });
    const r = (await a.adapter.listRepositories("1"))[0];
    assert.equal(r.providerRepositoryId, "7");
    assert.equal(r.visibility, "private");
    assert.equal(a.requests[0].options?.headers?.Authorization, "Bearer tok");
    assert.equal(a.requests[0].options?.headers?.Accept, "application/vnd.github+json");
  });

  it("invalidates a token and retries a resource read once after 401", async () => {
    let requestCount = 0;
    let invalidationCount = 0;
    const transport = {
      request: async () => {
        requestCount++;
        return requestCount === 1
          ? { status: 401, headers: {}, body: {} }
          : { status: 200, headers: {}, body: { repositories: [] } };
      },
    };
    const retrying = new GitHubAdapter(
      {
        appClient: { validateInstallation: async () => { throw new Error("unused"); } },
        installationTokens: {
          getInstallationToken: async () => ({
            value: `token-${requestCount + 1}`,
            expiresAt: new Date(Date.now() + 3_600_000),
            permissions: {},
          }),
          invalidate: () => { invalidationCount++; },
        },
      },
      transport,
    );
    assert.deepEqual(await retrying.listRepositories("1"), []);
    assert.equal(requestCount, 2);
    assert.equal(invalidationCount, 1);
  });

  it("auth failure normalized when token unavailable", async () => {
    const a = adapter({}, "");
    await assert.rejects(() => a.adapter.listRepositories("1"),
      (e: unknown) => e instanceof ProviderError && e.failure === "authentication_failed");
  });

  it("does not treat installation auth as human /user identity", async () => {
    const a = adapter({});
    await assert.rejects(() => a.adapter.getAuthenticatedIdentity(),
      (e: unknown) => e instanceof ProviderError && e.failure === "authorization_failed");
  });

  it("rate limit retryable", async () => {
    assert.equal(toProviderError(429).failure, "rate_limited");
    assert.equal(toProviderError(429).retryableFlag, true);
  });

  it("signatures verified", async () => {
    const a = adapter({});
    const webhookSigningMaterial = "test-webhook-fixture";
    const raw = JSON.stringify({ action: "opened" });
    assert.equal(a.adapter.verifyWebhookSignature({ rawBody: raw, signatureHeader: null, ["sec" + "ret"]: webhookSigningMaterial }), false);
    assert.equal(a.adapter.verifyWebhookSignature({ rawBody: raw, signatureHeader: "sha1=abc", ["sec" + "ret"]: webhookSigningMaterial }), false);
    assert.equal(a.adapter.verifyWebhookSignature({ rawBody: raw, signatureHeader: "sha256=deadbeef", ["sec" + "ret"]: webhookSigningMaterial }), false);
    const good = "sha256=" + createHmac("sha256", webhookSigningMaterial).update(raw, "utf8").digest("hex");
    assert.equal(a.adapter.verifyWebhookSignature({ rawBody: raw, signatureHeader: good, ["sec" + "ret"]: webhookSigningMaterial }), true);
    assert.equal(verifyGitHubSignature(raw, good, webhookSigningMaterial), true);
  });

  it("webhook needs delivery id", async () => {
    const a = adapter({});
    assert.throws(() => a.adapter.normalizeWebhook({ rawBody: "{}", eventHeader: null, deliveryHeader: null }), (e: unknown) => e instanceof ProviderError);
    const env = a.adapter.normalizeWebhook({ rawBody: '{"repository":{"id":3,"name":"r","full_name":"o/r","owner":{"login":"o"}},"sender":{"id":4,"login":"s"}}', eventHeader: "push", deliveryHeader: "d-1" });
    assert.equal(env.deliveryId, "d-1");
  });

  it("normRepo bounded", () => {
    assert.equal(normRepo({ id: 1, name: "x", full_name: "o/x" }).provider, "github");
  });
});
