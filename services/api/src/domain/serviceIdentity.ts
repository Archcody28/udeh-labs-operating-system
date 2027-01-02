/**
 * Provider-neutral service identity and per-secret consumer authorization contracts.
 *
 * This module defines policy/data boundaries only. It does not authenticate
 * workload proofs, provision service identities, persist grants, or release
 * plaintext. A production verifier must be selected and wired at composition
 * time after the deployment trust mechanism is approved.
 */

export type ServiceIdentityStatus = "active" | "revoked";

export interface ServiceIdentity {
  /** Stable identifier assigned by trusted service registration. */
  id: string;
  /** Organization binding resolved by the verifier/registry, never request input. */
  organizationId: string;
  /** Registered workload name, not caller-supplied authority. */
  workload: string;
  status: ServiceIdentityStatus;
  authenticatedAt: Date;
  expiresAt: Date;
  /** Normalized verifier mechanism identifier; never raw proof material. */
  proofType: string;
  /** Safe assertion/certificate identifier; never the assertion itself. */
  proofId: string;
}

/**
 * Compile-time marker for verifier-produced identities. This is not a runtime
 * security boundary: production trust must come from the concrete verifier and
 * trusted service registry, not from a TypeScript brand or object shape.
 */
declare const verifiedServiceIdentityBrand: unique symbol;

export interface VerifiedServiceIdentity {
  readonly identity: Readonly<ServiceIdentity>;
  readonly [verifiedServiceIdentityBrand]: true;
}

/** The proof type is deployment-adapter-specific and must never be logged. */
export interface ServiceIdentityVerifier<Proof = unknown> {
  verify(input: {
    proof: Proof;
    audience: string;
    correlationId: string;
  }): Promise<VerifiedServiceIdentity>;
}

export type SecretUseOperation = "use";

export interface SecretUseRequest {
  secretId: string;
  purpose: string;
  operation: SecretUseOperation;
}

export type SecretConsumerGrantStatus = "active" | "revoked";

export interface SecretConsumerGrant {
  id: string;
  organizationId: string;
  secretId: string;
  serviceIdentityId: string;
  purpose: string;
  operations: readonly SecretUseOperation[];
  status: SecretConsumerGrantStatus;
  notBefore: Date;
  expiresAt: Date;
  version: number;
}

export interface SecretUseAuthorizationInput {
  service: ServiceIdentity;
  request: SecretUseRequest;
  grant: SecretConsumerGrant | null;
  now: Date;
}

/**
 * Pure fail-closed policy predicate. Persistence must still load the secret and
 * grant with tenant-scoped SQL and recheck authoritative status on every use.
 * This function is not a substitute for service-proof verification or audit.
 */
export function isSecretUseAuthorized(input: SecretUseAuthorizationInput): boolean {
  const { service, request, grant, now } = input;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return false;
  if (!service || service.status !== "active" ||
      !(service.expiresAt instanceof Date) ||
      !Number.isFinite(service.expiresAt.getTime()) ||
      service.expiresAt.getTime() <= now.getTime()) return false;
  if (!service.id.trim() || !service.organizationId.trim() ||
      !service.workload.trim() || !service.proofType.trim() ||
      !service.proofId.trim()) return false;
  if (!request || request.operation !== "use" ||
      !request.secretId.trim() || !request.purpose.trim()) return false;
  if (!grant || grant.status !== "active") return false;
  if (!(grant.notBefore instanceof Date) || !(grant.expiresAt instanceof Date) ||
      !Number.isFinite(grant.notBefore.getTime()) ||
      !Number.isFinite(grant.expiresAt.getTime()) ||
      grant.notBefore.getTime() > now.getTime() ||
      grant.expiresAt.getTime() <= now.getTime()) return false;
  if (!Number.isSafeInteger(grant.version) || grant.version < 1) return false;
  return grant.organizationId === service.organizationId &&
    grant.secretId === request.secretId &&
    grant.serviceIdentityId === service.id &&
    grant.purpose === request.purpose &&
    grant.operations.includes(request.operation);
}
