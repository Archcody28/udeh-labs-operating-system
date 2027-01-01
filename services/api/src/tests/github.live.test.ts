// Optional live GitHub App contract test. Requires a dedicated test App installation.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  GitHubAppClient,
  GitHubAppJwtSigner,
  type GitHubAppTransport,
} from "../domain/integrationProviders/githubAppAuth.js";

const appId = process.env.GITHUB_APP_TEST_ID;
const privateKeyPem = process.env.GITHUB_APP_TEST_PRIVATE_KEY?.replace(/\\n/g, "\n");
const installationId = process.env.GITHUB_APP_TEST_INSTALLATION_ID;
const live = !!(appId && privateKeyPem && installationId);

describe("github live App contract (optional)", { skip: !live } as never, () => {
  it("validates the installation and obtains a working installation token", async () => {
    const signer = new GitHubAppJwtSigner({ appId: appId as string, privateKeyPem: privateKeyPem as string });
    const transport: GitHubAppTransport = {
      request: async (path, options) => {
        const response = await fetch(`https://api.github.com${path}`, {
          method: options.method,
          headers: options.headers,
          body: options.body,
        });
        let body: unknown = null;
        try { body = await response.json(); } catch { /* normalized below by client */ }
        return { status: response.status, headers: {}, body };
      },
    };
    const client = new GitHubAppClient(signer, transport);
    const installation = await client.validateInstallation(installationId as string);
    assert.equal(installation.installationId, installationId);

    const token = await client.createInstallationToken(installationId as string);
    assert.ok(token.expiresAt.getTime() > Date.now());
    const repositories = await fetch("https://api.github.com/installation/repositories?per_page=1", {
      headers: {
        Authorization: `Bearer ${token.value}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    assert.equal(repositories.status, 200);
  });
});
