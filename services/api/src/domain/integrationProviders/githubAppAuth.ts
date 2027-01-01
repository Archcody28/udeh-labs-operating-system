/** GitHub App authentication contracts and deterministic implementation.
 * Private-key material is injected by the composition root; this module does
 * not read environment variables, persist credentials, or select a KMS.
 */
import { createSign } from "node:crypto";

export interface GitHubAppTransport {
  request(path: string, options: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; headers: Record<string, string>; body: unknown }>;
}

export interface GitHubAppCredentials {
  appId: string;
  privateKeyPem: string;
}

export interface InstallationAccessToken {
  readonly value: string;
  readonly expiresAt: Date;
  readonly permissions: Readonly<Record<string, string>>;
}

export interface InstallationTokenProvider {
  getInstallationToken(installationId: string): Promise<InstallationAccessToken>;
  invalidate(installationId: string): void;
}

export class GitHubAppAuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubAppAuthenticationError";
  }
}

function validId(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value);
}

export class GitHubAppJwtSigner {
  constructor(
    private readonly credentials: GitHubAppCredentials,
    private readonly now: () => number = Date.now,
  ) {
    if (!validId(credentials.appId)) throw new GitHubAppAuthenticationError("invalid GitHub App ID");
    if (!credentials.privateKeyPem.includes("-----BEGIN")) {
      throw new GitHubAppAuthenticationError("GitHub App private key is unavailable");
    }
  }

  createJwt(): string {
    const issuedAt = Math.floor(this.now() / 1000) - 60;
    const expiresAt = issuedAt + 600;
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
      iat: issuedAt,
      exp: expiresAt,
      iss: this.credentials.appId,
    })}`;
    try {
      const signer = createSign("RSA-SHA256");
      signer.update(unsigned);
      signer.end();
      return `${unsigned}.${signer.sign(this.credentials.privateKeyPem).toString("base64url")}`;
    } catch {
      throw new GitHubAppAuthenticationError("GitHub App JWT signing failed");
    }
  }
}

export class GitHubAppClient {
  constructor(
    private readonly signer: GitHubAppJwtSigner,
    private readonly transport: GitHubAppTransport,
    private readonly now: () => number = Date.now,
  ) {}

  async validateInstallation(installationId: string): Promise<{
    installationId: string;
    accountId: string;
    accountLogin: string;
    accountType: string;
  }> {
    if (!validId(installationId)) throw new GitHubAppAuthenticationError("invalid installation ID");
    const response = await this.request(
      `/app/installations/${encodeURIComponent(installationId)}`,
      "GET",
    );
    if (!response || typeof response !== "object") {
      throw new GitHubAppAuthenticationError("malformed GitHub installation response");
    }
    const body = response as {
      id?: number;
      account?: { id?: number; login?: string; type?: string };
    };
    if (body.id == null || !body.account?.id || !body.account.login) {
      throw new GitHubAppAuthenticationError("malformed GitHub installation response");
    }
    if (String(body.id) !== installationId) {
      throw new GitHubAppAuthenticationError("GitHub installation identity mismatch");
    }
    return {
      installationId,
      accountId: String(body.account.id),
      accountLogin: body.account.login,
      accountType: body.account.type ?? "Unknown",
    };
  }

  async createInstallationToken(installationId: string): Promise<InstallationAccessToken> {
    if (!validId(installationId)) throw new GitHubAppAuthenticationError("invalid installation ID");
    const raw = await this.request(
      `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      "POST",
    );
    if (!raw || typeof raw !== "object") {
      throw new GitHubAppAuthenticationError("malformed GitHub installation token response");
    }
    const response = raw as { token?: string; expires_at?: string; permissions?: Record<string, string> };
    const expiry = typeof response.expires_at === "string" ? Date.parse(response.expires_at) : NaN;
    if (
      typeof response.token !== "string" || response.token.trim().length === 0 ||
      !Number.isFinite(expiry) || expiry <= this.now()
    ) {
      throw new GitHubAppAuthenticationError("malformed or expired GitHub installation token response");
    }
    return Object.freeze({
      value: response.token,
      expiresAt: new Date(expiry),
      permissions: Object.freeze({ ...(response.permissions ?? {}) }),
    });
  }

  private async request(path: string, method: "GET" | "POST"): Promise<unknown> {
    let response: Awaited<ReturnType<GitHubAppTransport["request"]>>;
    try {
      response = await this.transport.request(path, {
        method,
        headers: {
          Authorization: `Bearer ${this.signer.createJwt()}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
    } catch {
      throw new GitHubAppAuthenticationError("GitHub App request failed");
    }
    if (response.status < 200 || response.status >= 300) {
      throw new GitHubAppAuthenticationError("GitHub App authentication was rejected");
    }
    return response.body;
  }
}

/** Process-local cache only. Never persist installation access tokens here. */
export class CachedInstallationTokenProvider implements InstallationTokenProvider {
  private readonly cache = new Map<string, InstallationAccessToken>();

  constructor(
    private readonly client: Pick<GitHubAppClient, "createInstallationToken">,
    private readonly now: () => number = Date.now,
    private readonly refreshSkewMs = 60_000,
  ) {}

  async getInstallationToken(installationId: string): Promise<InstallationAccessToken> {
    const current = this.cache.get(installationId);
    if (current && current.expiresAt.getTime() - this.now() > this.refreshSkewMs) return current;
    this.cache.delete(installationId);
    const fresh = await this.client.createInstallationToken(installationId);
    if (fresh.expiresAt.getTime() <= this.now() + this.refreshSkewMs) {
      throw new GitHubAppAuthenticationError("GitHub installation token expires too soon");
    }
    this.cache.set(installationId, fresh);
    return fresh;
  }

  invalidate(installationId: string): void {
    this.cache.delete(installationId);
  }
}
