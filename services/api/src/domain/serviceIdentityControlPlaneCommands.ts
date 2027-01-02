/**
 * Provider-neutral command and persistence-port contracts for audited
 * service-identity and consumer-grant administration.
 *
 * No adapter is implemented here. A production adapter must enforce the
 * expected version and append the immutable audit event in the same database
 * transaction as the mutation. The runtime application role has no write grant.
 */
import { createHash } from "node:crypto";
import type { AuthPrincipal } from "./principal.js";
import { canAdministerServiceIdentity } from "./serviceIdentityControlPlane.js";

export interface ControlPlaneAuditContext {
  organizationId: string;
  actorId: string;
  principalType: "human";
  correlationId: string;
}

interface CommandBase {
  organizationId: string;
  idempotencyKey: string;
  audit: ControlPlaneAuditContext;
}

export interface RegisterServiceIdentityCommand extends CommandBase {
  action: "service-identity.register";
  expectedVersion: 0;
  identityId: string;
  workload: string;
  proofType: string;
  proofBindingId: string;
  expiresAt: Date;
}

export interface RevokeServiceIdentityCommand extends CommandBase {
  action: "service-identity.revoke";
  expectedVersion: number;
  identityId: string;
}

export interface CreateSecretConsumerGrantCommand extends CommandBase {
  action: "secret-consumer-grant.create";
  expectedVersion: 0;
  grantId: string;
  secretId: string;
  serviceIdentityId: string;
  purpose: string;
  operations: readonly ["use"];
  notBefore: Date;
  expiresAt: Date;
}

export interface RevokeSecretConsumerGrantCommand extends CommandBase {
  action: "secret-consumer-grant.revoke";
  expectedVersion: number;
  grantId: string;
}

export type ServiceIdentityControlCommand =
  | RegisterServiceIdentityCommand
  | RevokeServiceIdentityCommand
  | CreateSecretConsumerGrantCommand
  | RevokeSecretConsumerGrantCommand;

export type ServiceIdentityControlResult =
  | { status: "applied"; resourceId: string; version: number }
  | { status: "replayed"; resourceId: string; version: number }
  | { status: "conflict" }
  | { status: "idempotency-conflict" }
  | { status: "not-found" };

/**
 * The implementation must atomically:
 * 1. bind the mutation to organizationId and expectedVersion;
 * 2. enforce idempotencyKey against the canonical command digest;
 * 3. append an immutable success audit event with actor/correlation metadata;
 * 4. commit mutation, idempotency record and audit event together.
 * Any audit failure must roll back the mutation. No secret values or proof
 * material are accepted by these commands.
 */
export interface AuditedServiceIdentityControlPlanePort {
  applyAtomically(command: ServiceIdentityControlCommand): Promise<ServiceIdentityControlResult>;
}

/** Build audit identity only from the authenticated, server-resolved principal. */
export function controlPlaneAuditContext(
  actor: AuthPrincipal,
  organizationId: string,
): ControlPlaneAuditContext | null {
  if (actor.kind !== "human" || typeof actor.subjectId !== "string" ||
      !actor.subjectId.trim() || typeof actor.correlationId !== "string" ||
      !actor.correlationId.trim() || typeof organizationId !== "string" ||
      !organizationId.trim() || !Array.isArray(actor.memberships)) return null;
  const membership = actor.memberships.find((item) =>
    item && item.organizationId === organizationId && item.status === "active" &&
    (item.role === "owner" || item.role === "admin")
  );
  if (!membership) return null;
  return {
    organizationId,
    actorId: actor.subjectId,
    principalType: "human",
    correlationId: actor.correlationId,
  };
}

/** Shared structural checks for optimistic versions and idempotency keys. */
export function isValidControlPlaneCommand(command: ServiceIdentityControlCommand): boolean {
  if (!command || typeof command !== "object" ||
      typeof command.organizationId !== "string" || !command.organizationId.trim() ||
      typeof command.idempotencyKey !== "string" || !command.idempotencyKey.trim() ||
      !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 0 ||
      command.audit?.organizationId !== command.organizationId ||
      command.audit?.principalType !== "human" ||
      !command.audit.actorId?.trim() || !command.audit.correlationId?.trim()) return false;

  const nonblank = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0;
  switch (command.action) {
    case "service-identity.register":
      return command.expectedVersion === 0 && nonblank(command.identityId) &&
        nonblank(command.workload) && nonblank(command.proofType) &&
        nonblank(command.proofBindingId) && command.expiresAt instanceof Date &&
        Number.isFinite(command.expiresAt.getTime());
    case "service-identity.revoke":
      return command.expectedVersion >= 1 && nonblank(command.identityId);
    case "secret-consumer-grant.create":
      return command.expectedVersion === 0 && nonblank(command.grantId) &&
        nonblank(command.secretId) && nonblank(command.serviceIdentityId) &&
        nonblank(command.purpose) && Array.isArray(command.operations) && command.operations.length === 1 &&
        command.operations[0] === "use" && command.notBefore instanceof Date &&
        command.expiresAt instanceof Date &&
        Number.isFinite(command.notBefore.getTime()) &&
        Number.isFinite(command.expiresAt.getTime()) &&
        command.notBefore.getTime() < command.expiresAt.getTime();
    case "secret-consumer-grant.revoke":
      return command.expectedVersion >= 1 && nonblank(command.grantId);
    default:
      return false;
  }
}


/**
 * Stable semantic representation for an adapter's idempotency digest.
 * The idempotency key is the lookup key, not part of its own digest.
 * Correlation IDs are intentionally excluded so a safe client retry may use
 * a new request correlation while still identifying the same command.
 * Actor, tenant, action, version precondition and every mutation field remain
 * part of the representation. Adapters must hash these exact UTF-8 bytes and
 * scope the idempotency record by organization, action and idempotency key.
 */
export function canonicalServiceIdentityControlCommand(
  command: ServiceIdentityControlCommand,
): string | null {
  if (!isValidControlPlaneCommand(command)) return null;

  const authority = [
    command.organizationId,
    command.audit.actorId,
    command.audit.principalType,
    command.action,
    command.expectedVersion,
  ] as const;

  switch (command.action) {
    case "service-identity.register":
      return JSON.stringify([
        ...authority,
        command.identityId,
        command.workload,
        command.proofType,
        command.proofBindingId,
        command.expiresAt.toISOString(),
      ]);
    case "service-identity.revoke":
      return JSON.stringify([...authority, command.identityId]);
    case "secret-consumer-grant.create":
      return JSON.stringify([
        ...authority,
        command.grantId,
        command.secretId,
        command.serviceIdentityId,
        command.purpose,
        [...command.operations],
        command.notBefore.toISOString(),
        command.expiresAt.toISOString(),
      ]);
    case "secret-consumer-grant.revoke":
      return JSON.stringify([...authority, command.grantId]);
    default:
      return null;
  }
}


/**
 * SHA-256 fingerprint of the canonical UTF-8 command representation.
 * Returns null for invalid commands. Adapters may persist this digest with
 * their scoped idempotency record, but must still enforce atomicity there.
 */
export function serviceIdentityControlCommandDigest(
  command: ServiceIdentityControlCommand,
): string | null {
  const canonical = canonicalServiceIdentityControlCommand(command);
  if (canonical === null) return null;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export type ServiceIdentityControlIdempotencyDecision =
  | "new-command"
  | "replayed"
  | "idempotency-conflict"
  | "invalid-command"
  | "invalid-stored-digest";

/**
 * Pure comparison for an adapter after it has looked up the scoped idempotency
 * record. This does not perform lookup, locking, or persistence: adapters must
 * serialize concurrent claims and commit the idempotency record, mutation and
 * immutable audit event atomically.
 */
export function classifyServiceIdentityControlIdempotency(
  storedDigest: string | null,
  command: ServiceIdentityControlCommand,
): ServiceIdentityControlIdempotencyDecision {
  const requestedDigest = serviceIdentityControlCommandDigest(command);
  if (requestedDigest === null) return "invalid-command";
  if (storedDigest === null) return "new-command";
  if (!/^[a-f0-9]{64}$/.test(storedDigest)) return "invalid-stored-digest";
  return storedDigest === requestedDigest ? "replayed" : "idempotency-conflict";
}


export type ServiceIdentityControlExecutionResult =
  | ServiceIdentityControlResult
  | { status: "denied" }
  | { status: "invalid-command" };

/**
 * Authorization and command-shape gate shared by future control-plane adapters.
 * The injected port remains responsible for atomic database mutation, version
 * enforcement, idempotency and same-transaction immutable audit persistence.
 */
export async function executeServiceIdentityControlCommand(input: {
  actor: AuthPrincipal | null;
  command: ServiceIdentityControlCommand;
  now: Date;
  port: AuditedServiceIdentityControlPlanePort;
}): Promise<ServiceIdentityControlExecutionResult> {
  const { actor, command, now, port } = input;
  if (!actor || !command || !canAdministerServiceIdentity({
    actor,
    organizationId: command.organizationId,
    action: command.action,
    now,
  })) return { status: "denied" };

  if (!isValidControlPlaneCommand(command) ||
      command.audit.actorId !== actor.subjectId ||
      command.audit.correlationId !== actor.correlationId ||
      command.audit.organizationId !== command.organizationId ||
      command.audit.principalType !== actor.kind) {
    return { status: "invalid-command" };
  }

  // Structural validity is not enough: never register an already-expired
  // identity or create a grant whose expiry has already elapsed. Future
  // notBefore values remain valid for intentionally scheduled grants.
  if ((command.action === "service-identity.register" ||
       command.action === "secret-consumer-grant.create") &&
      command.expiresAt.getTime() <= now.getTime()) {
    return { status: "invalid-command" };
  }

  return port.applyAtomically(command);
}
