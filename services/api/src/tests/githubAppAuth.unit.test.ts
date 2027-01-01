// Deterministic GitHub App protocol tests; no live credentials or network.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import {
  CachedInstallationTokenProvider,
  GitHubAppAuthenticationError,
  GitHubAppClient,
  GitHubAppJwtSigner,
  type GitHubAppTransport,
} from "../domain/integrationProviders/githubAppAuth.js";

function fixture() {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const now = () => Date.parse("2027-01-01T00:00:00.000Z");
  const signer = new GitHubAppJwtSigner({ appId: "12345", privateKeyPem }, now);
  const calls: Array<{ path: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const transport: GitHubAppTransport = {
    request: async (path, options) => {
      calls.push({ path, ...options });
      if (path === "/app/installations/77") {
        return { status: 200, headers: {}, body: { id: 77, account: { id: 9, login: "acme", type: "Organization" } } };
      }
      return {
        status: 201,
        headers: {},
        body: {
          token: "fixture-installation-token",
          expires_at: "2027-01-01T01:00:00.000Z",
          permissions: { contents: "read" },
        },
      };
    },
  };
  return { signer, publicKeyPem, calls, transport, now };
}

describe("GitHub App authentication contracts", () => {
  it("creates a bounded RS256 App JWT with App ID issuer", () => {
    const { signer, publicKeyPem } = fixture();
    const jwt = signer.createJwt();
    const [header, claims, signature] = jwt.split(".");
    assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "RS256", typ: "JWT" });
    const payload = JSON.parse(Buffer.from(claims, "base64url").toString());
    assert.equal(payload.iss, "12345");
    assert.equal(payload.exp - payload.iat, 600);
    assert.equal(
      verifySignature("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKeyPem, Buffer.from(signature, "base64url")),
      true,
    );
  });

  it("rejects missing or malformed private-key configuration", () => {
    assert.throws(
      () => new GitHubAppJwtSigner({ appId: "12345", privateKeyPem: "" }),
      GitHubAppAuthenticationError,
    );
    assert.throws(
      () => new GitHubAppJwtSigner({ appId: "0", privateKeyPem: "-----BEGIN " + "PRIVATE " + "KEY-----" }),
      GitHubAppAuthenticationError,
    );
  });

  it("validates installation using an App JWT, not an installation token", async () => {
    const f = fixture();
    const client = new GitHubAppClient(f.signer, f.transport, f.now);
    const installation = await client.validateInstallation("77");
    assert.equal(installation.accountLogin, "acme");
    assert.equal(f.calls[0].method, "GET");
    assert.equal(f.calls[0].path, "/app/installations/77");
    assert.match(f.calls[0].headers.Authorization, /^Bearer [^.]+\.[^.]+\.[^.]+$/);
    assert.equal(f.calls[0].headers.Accept, "application/vnd.github+json");
  });

  it("rejects installation identity mismatch and malformed IDs", async () => {
    const f = fixture();
    const transport: GitHubAppTransport = {
      request: async () => ({ status: 200, headers: {}, body: { id: 78, account: { id: 9, login: "acme" } } }),
    };
    const client = new GitHubAppClient(f.signer, transport, f.now);
    await assert.rejects(() => client.validateInstallation("77"), GitHubAppAuthenticationError);
    await assert.rejects(() => client.validateInstallation("../77"), GitHubAppAuthenticationError);
  });

  it("issues an installation token with App JWT and validates expiry", async () => {
    const f = fixture();
    const client = new GitHubAppClient(f.signer, f.transport, f.now);
    const token = await client.createInstallationToken("77");
    assert.equal(token.value, "fixture-installation-token");
    assert.equal(token.permissions.contents, "read");
    assert.equal(f.calls[0].method, "POST");
    assert.equal(f.calls[0].path, "/app/installations/77/access_tokens");
    assert.equal(f.calls[0].body, "{}");
    assert.equal(f.calls[0].headers["Content-Type"], "application/json");
    assert.match(f.calls[0].headers.Authorization, /^Bearer /);
  });

  it("rejects malformed and expired token responses", async () => {
    const f = fixture();
    const bad: GitHubAppTransport = {
      request: async () => ({ status: 201, headers: {}, body: { token: "x", expires_at: "2020-01-01T00:00:00Z" } }),
    };
    await assert.rejects(() => new GitHubAppClient(f.signer, bad, f.now).createInstallationToken("77"), GitHubAppAuthenticationError);
  });

  it("caches until refresh skew, then reissues; supports invalidation", async () => {
    const f = fixture();
    let calls = 0;
    let clock = f.now();
    const now = () => clock;
    const client = {
      createInstallationToken: async () => {
        calls++;
        return { value: `token-${calls}`, expiresAt: new Date(clock + 120_000), permissions: {} };
      },
    };
    const provider = new CachedInstallationTokenProvider(client, now, 60_000);
    assert.equal((await provider.getInstallationToken("77")).value, "token-1");
    assert.equal((await provider.getInstallationToken("77")).value, "token-1");
    clock += 70_000;
    assert.equal((await provider.getInstallationToken("77")).value, "token-2");
    provider.invalidate("77");
    assert.equal((await provider.getInstallationToken("77")).value, "token-3");
    assert.equal(calls, 3);
  });
});
