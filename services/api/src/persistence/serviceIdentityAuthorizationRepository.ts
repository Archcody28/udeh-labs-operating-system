/**
 * Read-only, tenant-scoped snapshot for secret-use policy evaluation.
 *
 * Call only after a trusted ServiceIdentityVerifier has authenticated the
 * workload. The database is authoritative for current identity, secret and
 * grant lifecycle state. This repository never returns secret material.
 */
import type {
  ServiceIdentity,
  SecretConsumerGrant,
  SecretUseRequest,
  VerifiedServiceIdentity,
} from "../domain/serviceIdentity.js";
import { getPool } from "./db.js";

export interface ManagedSecretAuthorizationMetadata {
  id: string;
  organizationId: string;
  status: "active" | "revoked" | "expired";
  version: number;
}

export interface SecretUseAuthorizationSnapshot {
  service: ServiceIdentity;
  managedResource: ManagedSecretAuthorizationMetadata;
  grant: SecretConsumerGrant;
}

/**
 * Loads current authorization metadata in one statement. Organization scope
 * comes exclusively from the verifier-produced identity; caller request data
 * supplies only the secret ID, purpose and operation. Missing, inactive,
 * expired or cross-tenant records fail closed as null.
 */
export class PostgresServiceIdentityAuthorizationRepository {
  async loadSnapshot(input: {
    verifiedIdentity: VerifiedServiceIdentity;
    request: SecretUseRequest;
    now?: Date;
  }): Promise<SecretUseAuthorizationSnapshot | null> {
    const identity = input.verifiedIdentity?.identity;
    const request = input.request;
    const now = input.now ?? new Date();

    if (!identity || !identity.id?.trim() || !identity.organizationId?.trim() ||
        !request || !request.secretId?.trim() || !request.purpose?.trim() ||
        request.operation !== "use" ||
        !(now instanceof Date) || !Number.isFinite(now.getTime())) {
      return null;
    }

    const result = await getPool().query(
      `SELECT
         si.id AS service_id, si.organization_id, si.workload,
         si.status AS service_status, si.authenticated_at, si.expires_at AS service_expires_at,
         si.proof_type, si.proof_binding_id,
         ms.id AS managed_secret_id, ms.status AS managed_secret_status,
         ms.version AS managed_secret_version,
         scg.id AS grant_id, scg.secret_id, scg.service_identity_id,
         scg.purpose, scg.operations, scg.status AS grant_status,
         scg.not_before, scg.expires_at AS grant_expires_at, scg.version AS grant_version
       FROM service_identities si
       JOIN managed_secrets ms
         ON ms.organization_id = si.organization_id
        AND ms.id = $3
        AND ms.status = 'active'
       JOIN secret_consumer_grants scg
         ON scg.organization_id = si.organization_id
        AND scg.secret_id = ms.id
        AND scg.service_identity_id = si.id
        AND scg.purpose = $4
       WHERE si.id = $1
         AND si.organization_id = $2
       LIMIT 1`,
      [identity.id, identity.organizationId, request.secretId, request.purpose],
    );

    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;

    // Null/invalid timestamps deliberately remain invalid Dates so the pure
    // policy predicate denies rather than silently inventing an expiry.
    const service: ServiceIdentity = {
      id: String(row.service_id),
      organizationId: String(row.organization_id),
      workload: String(row.workload),
      status: row.service_status === "active" ? "active" : "revoked",
      authenticatedAt: row.authenticated_at ? new Date(row.authenticated_at as Date) : new Date(Number.NaN),
      expiresAt: row.service_expires_at ? new Date(row.service_expires_at as Date) : new Date(Number.NaN),
      proofType: String(row.proof_type),
      proofId: String(row.proof_binding_id),
    };
    const managedResource: ManagedSecretAuthorizationMetadata = {
      id: String(row.managed_secret_id),
      organizationId: String(row.organization_id),
      status: row.managed_secret_status === "active" ? "active"
        : row.managed_secret_status === "revoked" ? "revoked" : "expired",
      version: Number(row.managed_secret_version),
    };
    const grant: SecretConsumerGrant = {
      id: String(row.grant_id),
      organizationId: String(row.organization_id),
      secretId: String(row.secret_id),
      serviceIdentityId: String(row.service_identity_id),
      purpose: String(row.purpose),
      operations: Array.isArray(row.operations)
        ? row.operations.filter((value): value is "use" => value === "use")
        : [],
      status: row.grant_status === "active" ? "active" : "revoked",
      notBefore: new Date(row.not_before as Date),
      expiresAt: new Date(row.grant_expires_at as Date),
      version: Number(row.grant_version),
    };
    return { service, managedResource, grant };
  }
}
