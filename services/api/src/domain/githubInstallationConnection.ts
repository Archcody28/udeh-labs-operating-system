/** State-bound GitHub App installation callback contract.
 * This service validates callback ownership but deliberately does not connect
 * an integration: secure credential persistence is a separate prerequisite.
 */
import { randomBytes } from "node:crypto";
import { TenantContext } from "./tenancy.js";
import { ConflictError, ValidationError } from "./errors.js";
import { IntegrationRepository, integrationRepository } from "../persistence/integrationRepository.js";
import {
  GitHubInstallationStateStore,
  GitHubInstallationStateRecord,
  hashGitHubInstallationState,
} from "../persistence/githubInstallationStateRepository.js";
import { GitHubAppClient } from "./integrationProviders/githubAppAuth.js";

const STATE_TTL_MS = 10 * 60 * 1000;

export interface GitHubInstallationStart {
  state: string;
  expiresAt: string;
}

export interface GitHubInstallationCallbackResult extends GitHubInstallationStateRecord {
  installation: {
    installationId: string;
    accountId: string;
    accountLogin: string;
    accountType: string;
  };
}

export class GitHubInstallationConnectionService {
  constructor(
    private readonly states: GitHubInstallationStateStore,
    private readonly appClient: Pick<GitHubAppClient, "validateInstallation">,
    private readonly integrations: Pick<IntegrationRepository, "find"> = integrationRepository,
    private readonly now: () => number = Date.now,
    private readonly createState: () => string = () => randomBytes(32).toString("base64url"),
  ) {}

  async begin(ctx: TenantContext, integrationId: string, expectedVersion: number): Promise<GitHubInstallationStart> {
    if (!ctx.organizationId || !ctx.actorId) throw new ValidationError("authenticated organization context required");
    if (!integrationId || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new ValidationError("valid integration and version required");
    }
    const integration = await this.integrations.find(ctx, integrationId);
    if (!integration || integration.kind !== "github") throw new ConflictError("GitHub integration is unavailable");
    if (integration.status !== "pending" || Number(integration.version) !== expectedVersion) {
      throw new ConflictError("GitHub integration is not pending at the expected version");
    }
    const state = this.createState();
    if (!/^[A-Za-z0-9_-]{40,}$/.test(state)) throw new Error("state generator returned an invalid value");
    const expiresAt = new Date(this.now() + STATE_TTL_MS);
    const record: GitHubInstallationStateRecord = {
      organizationId: ctx.organizationId,
      integrationId,
      actorId: ctx.actorId,
      integrationVersion: expectedVersion,
    };
    await this.states.create(hashGitHubInstallationState(state), record, expiresAt);
    return { state, expiresAt: expiresAt.toISOString() };
  }

  async complete(state: string, installationId: string): Promise<GitHubInstallationCallbackResult> {
    if (!/^[A-Za-z0-9_-]{40,}$/.test(state)) throw new ValidationError("invalid GitHub callback state");
    if (!/^[1-9][0-9]*$/.test(installationId)) throw new ValidationError("invalid GitHub installation ID");

    // Consume before external I/O. Concurrent callbacks and replay can never
    // both proceed; failed external validation requires a fresh connection.
    const record = await this.states.consume(hashGitHubInstallationState(state), new Date(this.now()));
    if (!record) throw new ConflictError("GitHub callback state is invalid, expired, or already used");

    const integration = await this.integrations.find({
      organizationId: record.organizationId,
      actorId: record.actorId,
      principalType: "human",
      correlationId: "github-installation-callback",
    }, record.integrationId);
    if (!integration || integration.kind !== "github" ||
        integration.status !== "pending" || Number(integration.version) !== record.integrationVersion) {
      throw new ConflictError("GitHub integration changed during installation");
    }

    const installation = await this.appClient.validateInstallation(installationId);
    if (installation.installationId !== installationId) {
      throw new ConflictError("GitHub installation identity mismatch");
    }
    return { ...record, installation };
  }
}

export { STATE_TTL_MS };
