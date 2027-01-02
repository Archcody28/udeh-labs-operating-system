// Real PostgreSQL schema and tenant-isolation tests for service identities and grants.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const hasDb = !!process.env.DATABASE_URL;

describe("service identity and secret consumer grant persistence (PostgreSQL)", { skip: !hasDb } as never, () => {
  before(async () => {
    const { migrateUp } = await import("../persistence/migrate.js");
    await migrateUp(process.env.DATABASE_URL as string);
  });

  it("enforces tenant-consistent service, secret, and grant references", async () => {
    const { OrganizationRepository } = await import("../persistence/tenancyRepositories.js");
    const { getPool } = await import("../persistence/db.js");
    const pool = getPool();
    const suffix = randomUUID().replace(/-/g, "");
    const organizations = new OrganizationRepository();
    const orgA = await organizations.create("Service grant A " + suffix, "svc-a-" + suffix);
    const orgB = await organizations.create("Service grant B " + suffix, "svc-b-" + suffix);

    const service = await pool.query(
      `INSERT INTO service_identities
         (organization_id, workload, proof_type, proof_binding_id)
       VALUES ($1, 'github-runtime', 'test-only', $2) RETURNING id`,
      [orgA.id, "proof-" + suffix],
    );
    const secret = await pool.query(
      `INSERT INTO managed_secrets (organization_id, secret_reference)
       VALUES ($1, $2) RETURNING id`,
      [orgA.id, "vaultref:test:" + suffix],
    );

    const grant = await pool.query(
      `INSERT INTO secret_consumer_grants
         (organization_id, secret_id, service_identity_id, purpose, expires_at)
       VALUES ($1,$2,$3,'github.installation-token',now()+interval '1 hour')
       RETURNING id, version, status`,
      [orgA.id, secret.rows[0].id, service.rows[0].id],
    );
    assert.equal(grant.rowCount, 1);
    assert.equal(grant.rows[0].status, "active");
    assert.equal(grant.rows[0].version, 1);

    await assert.rejects(
      pool.query(
        `INSERT INTO secret_consumer_grants
           (organization_id, secret_id, service_identity_id, purpose, expires_at)
         VALUES ($1,$2,$3,'cross-tenant-secret',now()+interval '1 hour')`,
        [orgB.id, secret.rows[0].id, service.rows[0].id],
      ),
      (error: unknown) => (error as { code?: string }).code === "23503",
    );

    const otherService = await pool.query(
      `INSERT INTO service_identities
         (organization_id, workload, proof_type, proof_binding_id)
       VALUES ($1, 'other-runtime', 'test-only', $2) RETURNING id`,
      [orgB.id, "proof-other-" + suffix],
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO secret_consumer_grants
           (organization_id, secret_id, service_identity_id, purpose, expires_at)
         VALUES ($1,$2,$3,'cross-tenant-service',now()+interval '1 hour')`,
        [orgA.id, secret.rows[0].id, otherService.rows[0].id],
      ),
      (error: unknown) => (error as { code?: string }).code === "23503",
    );

    await assert.rejects(
      pool.query(
        `INSERT INTO secret_consumer_grants
           (organization_id, secret_id, service_identity_id, purpose, operations, expires_at)
         VALUES ($1,$2,$3,'unsupported-operation',ARRAY['delete'],now()+interval '1 hour')`,
        [orgA.id, secret.rows[0].id, service.rows[0].id],
      ),
      (error: unknown) => (error as { code?: string }).code === "23514",
    );

    await assert.rejects(
      pool.query(
        `INSERT INTO secret_consumer_grants
           (organization_id, secret_id, service_identity_id, purpose, not_before, expires_at)
         VALUES ($1,$2,$3,'invalid-window',now()+interval '2 hours',now()+interval '1 hour')`,
        [orgA.id, secret.rows[0].id, service.rows[0].id],
      ),
      (error: unknown) => (error as { code?: string }).code === "23514",
    );

    const privilege = await pool.query(
      `SELECT
         has_table_privilege('udehlabs_app','service_identities','SELECT') AS can_read_identity,
         has_table_privilege('udehlabs_app','service_identities','INSERT') AS can_insert_identity,
         has_table_privilege('udehlabs_app','secret_consumer_grants','SELECT') AS can_read_grants,
         has_table_privilege('udehlabs_app','secret_consumer_grants','UPDATE') AS can_update_grants,
         has_table_privilege('udehlabs_app','managed_secrets','SELECT') AS can_read_secrets`,
    );
    assert.equal(privilege.rows[0].can_read_identity, true);
    assert.equal(privilege.rows[0].can_read_grants, true);
    assert.equal(privilege.rows[0].can_read_secrets, true);
    assert.equal(privilege.rows[0].can_insert_identity, false);
    assert.equal(privilege.rows[0].can_update_grants, false);
  });
  it("loads only current tenant-scoped authorization metadata and fails closed on lifecycle changes", async () => {
    const { OrganizationRepository } = await import("../persistence/tenancyRepositories.js");
    const { getPool } = await import("../persistence/db.js");
    const { PostgresServiceIdentityAuthorizationRepository } = await import("../persistence/serviceIdentityAuthorizationRepository.js");
    const { isSecretUseAuthorized } = await import("../domain/serviceIdentity.js");
    const pool = getPool();
    const suffix = randomUUID().replace(/-/g, "");
    const organizations = new OrganizationRepository();
    const org = await organizations.create("Authorization snapshot " + suffix, "auth-snapshot-" + suffix);
    const otherOrg = await organizations.create("Authorization other " + suffix, "auth-other-" + suffix);
    const serviceResult = await pool.query(
      `INSERT INTO service_identities
         (organization_id, workload, proof_type, proof_binding_id, authenticated_at, expires_at)
       VALUES ($1,'github-runtime','test-only',$2,now(),now()+interval '1 hour') RETURNING id`,
      [org.id, "snapshot-proof-" + suffix],
    );
    const secretResult = await pool.query(
      `INSERT INTO managed_secrets (organization_id, secret_reference)
       VALUES ($1,$2) RETURNING id`,
      [org.id, "vaultref:snapshot:" + suffix],
    );
    await pool.query(
      `INSERT INTO secret_consumer_grants
         (organization_id, secret_id, service_identity_id, purpose, expires_at)
       VALUES ($1,$2,$3,'github.installation-token',now()+interval '1 hour')`,
      [org.id, secretResult.rows[0].id, serviceResult.rows[0].id],
    );

    const verifiedIdentity = {
      identity: {
        id: serviceResult.rows[0].id,
        organizationId: org.id,
        workload: "github-runtime",
        status: "active" as const,
        authenticatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        proofType: "test-only",
        proofId: "snapshot-proof-" + suffix,
      },
    } as import("../domain/serviceIdentity.js").VerifiedServiceIdentity;
    const request = {
      secretId: secretResult.rows[0].id,
      purpose: "github.installation-token",
      operation: "use" as const,
    };
    const repository = new PostgresServiceIdentityAuthorizationRepository();
    const now = new Date();
    const snapshot = await repository.loadSnapshot({ verifiedIdentity, request, now });
    assert.ok(snapshot);
    assert.equal(snapshot.managedResource.id, secretResult.rows[0].id);
    assert.equal(snapshot.managedResource.organizationId, org.id);
    assert.equal(snapshot.managedResource.status, "active");
    assert.equal(snapshot.managedResource.version, 1);
    assert.equal(isSecretUseAuthorized({ service: snapshot.service, grant: snapshot.grant, request, now }), true);

    await pool.query(
      "UPDATE service_identities SET status='revoked', version=version+1 WHERE organization_id=$1 AND id=$2",
      [org.id, serviceResult.rows[0].id],
    );
    const revokedIdentity = await repository.loadSnapshot({ verifiedIdentity, request, now });
    assert.ok(revokedIdentity);
    assert.equal(isSecretUseAuthorized({
      service: revokedIdentity.service, grant: revokedIdentity.grant, request, now,
    }), false);
    await pool.query(
      "UPDATE service_identities SET status='active', version=version+1 WHERE organization_id=$1 AND id=$2",
      [org.id, serviceResult.rows[0].id],
    );

    const wrongTenant = await repository.loadSnapshot({
      verifiedIdentity: {
        identity: { ...verifiedIdentity.identity, organizationId: otherOrg.id },
      } as import("../domain/serviceIdentity.js").VerifiedServiceIdentity,
      request,
      now,
    });
    assert.equal(wrongTenant, null);

    await pool.query(
      "UPDATE secret_consumer_grants SET status='revoked', version=version+1 WHERE organization_id=$1 AND secret_id=$2",
      [org.id, secretResult.rows[0].id],
    );
    const revokedGrant = await repository.loadSnapshot({ verifiedIdentity, request, now });
    assert.ok(revokedGrant);
    assert.equal(isSecretUseAuthorized({
      service: revokedGrant.service, grant: revokedGrant.grant, request, now,
    }), false);

    await pool.query(
      "UPDATE managed_secrets SET status='revoked', version=version+1 WHERE organization_id=$1 AND id=$2",
      [org.id, secretResult.rows[0].id],
    );
    assert.equal(await repository.loadSnapshot({ verifiedIdentity, request, now }), null);
  });

});
