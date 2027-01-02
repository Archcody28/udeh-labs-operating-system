import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AuthPrincipal } from "../domain/principal.js";
import {
  controlPlaneAuditContext,
  isValidControlPlaneCommand,
  canonicalServiceIdentityControlCommand,
  serviceIdentityControlCommandDigest,
  classifyServiceIdentityControlIdempotency,
  executeServiceIdentityControlCommand,
  type ServiceIdentityControlCommand,
} from "../domain/serviceIdentityControlPlaneCommands.js";

const actor: AuthPrincipal = {
  kind: "human",
  subjectId: "user_owner",
  assurance: "stepped-up",
  memberships: [{ organizationId: "org_a", role: "owner", status: "active" }],
  correlationId: "corr_control_1",
};
const audit = controlPlaneAuditContext(actor, "org_a")!;
const identityCommand: ServiceIdentityControlCommand = {
  action: "service-identity.register",
  organizationId: "org_a",
  idempotencyKey: "idem_identity_1",
  expectedVersion: 0,
  identityId: "svc_1",
  workload: "billing-worker",
  proofType: "workload-identity",
  proofBindingId: "binding_1",
  expiresAt: new Date("2027-02-01T00:00:00.000Z"),
  audit,
};

describe("audited service identity control command contracts", () => {
  it("derives audit actor and organization from an active owner membership", () => {
    assert.deepEqual(audit, {
      organizationId: "org_a",
      actorId: "user_owner",
      principalType: "human",
      correlationId: "corr_control_1",
    });
  });

  it("rejects non-human, non-admin, cross-organization and malformed actors", () => {
    assert.equal(controlPlaneAuditContext({ ...actor, kind: "agent" }, "org_a"), null);
    assert.equal(controlPlaneAuditContext({
      ...actor, memberships: [{ organizationId: "org_a", role: "developer", status: "active" }],
    }, "org_a"), null);
    assert.equal(controlPlaneAuditContext(actor, "org_b"), null);
    assert.equal(controlPlaneAuditContext({ ...actor, correlationId: " " }, "org_a"), null);
  });

  it("accepts a valid create command with the initial version precondition", () => {
    assert.equal(isValidControlPlaneCommand(identityCommand), true);
  });

  it("requires positive versions for revocation and zero for creation", () => {
    assert.equal(isValidControlPlaneCommand({
      action: "service-identity.revoke", organizationId: "org_a",
      idempotencyKey: "idem_revoke_1", expectedVersion: 1, identityId: "svc_1", audit,
    }), true);
    assert.equal(isValidControlPlaneCommand({
      ...identityCommand, expectedVersion: 1,
    } as unknown as ServiceIdentityControlCommand), false);
    assert.equal(isValidControlPlaneCommand({
      action: "secret-consumer-grant.revoke", organizationId: "org_a",
      idempotencyKey: "idem_revoke_2", expectedVersion: 0, grantId: "grant_1", audit,
    }), false);
  });

  it("validates consumer grant scope, operation and bounded validity", () => {
    const command: ServiceIdentityControlCommand = {
      action: "secret-consumer-grant.create",
      organizationId: "org_a",
      idempotencyKey: "idem_grant_1",
      expectedVersion: 0,
      grantId: "grant_1",
      secretId: "secret_1",
      serviceIdentityId: "svc_1",
      purpose: "invoice-processing",
      operations: ["use"],
      notBefore: new Date("2027-01-02T00:00:00.000Z"),
      expiresAt: new Date("2027-02-02T00:00:00.000Z"),
      audit,
    };
    assert.equal(isValidControlPlaneCommand(command), true);
    assert.equal(isValidControlPlaneCommand({
      ...command, expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    }), false);
    assert.equal(isValidControlPlaneCommand({
      ...command, operations: ["rotate"] as unknown as readonly ["use"],
    }), false);
  });

  it("rejects expired identity registrations and consumer grants before persistence", async () => {
    let calls = 0;
    const port = {
      async applyAtomically() {
        calls += 1;
        return { status: "applied" as const, resourceId: "unused", version: 1 };
      },
    };
    const now = new Date("2027-01-02T10:00:00.000Z");

    const expiredIdentity = {
      ...identityCommand,
      expiresAt: new Date("2027-01-02T09:59:59.999Z"),
    };
    const identityResult = await executeServiceIdentityControlCommand({
      actor,
      command: expiredIdentity,
      now,
      port,
    });
    assert.deepEqual(identityResult, { status: "invalid-command" });

    const expiredGrant: ServiceIdentityControlCommand = {
      action: "secret-consumer-grant.create",
      organizationId: "org_a",
      idempotencyKey: "idem_expired_grant",
      expectedVersion: 0,
      grantId: "grant_expired",
      secretId: "secret_1",
      serviceIdentityId: "svc_1",
      purpose: "invoice-processing",
      operations: ["use"],
      notBefore: new Date("2027-01-01T00:00:00.000Z"),
      expiresAt: new Date("2027-01-02T10:00:00.000Z"),
      audit,
    };
    const grantResult = await executeServiceIdentityControlCommand({
      actor,
      command: expiredGrant,
      now,
      port,
    });
    assert.deepEqual(grantResult, { status: "invalid-command" });
    assert.equal(calls, 0);
  });

  it("produces stable idempotency input while binding every mutation field and actor", () => {
    const canonical = canonicalServiceIdentityControlCommand(identityCommand);
    assert.equal(typeof canonical, "string");
    assert.equal(canonicalServiceIdentityControlCommand({
      ...identityCommand,
      audit: { ...audit, correlationId: "corr_retry_2" },
    }), canonical);
    assert.notEqual(canonicalServiceIdentityControlCommand({
      ...identityCommand,
      workload: "different-worker",
    }), canonical);
    assert.notEqual(canonicalServiceIdentityControlCommand({
      ...identityCommand,
      audit: { ...audit, actorId: "different_user" },
    }), canonical);
    assert.notEqual(canonicalServiceIdentityControlCommand({
      ...identityCommand,
      expectedVersion: 1,
    } as unknown as ServiceIdentityControlCommand), canonical);
    assert.equal(canonicalServiceIdentityControlCommand({
      ...identityCommand,
      expiresAt: new Date(Number.NaN),
    } as unknown as ServiceIdentityControlCommand), null);
  });

  it("computes a stable SHA-256 digest over the exact canonical UTF-8 representation", () => {
    assert.equal(
      serviceIdentityControlCommandDigest(identityCommand),
      "6e5d41e12b6e96f63ddc730e4df5d13c68aadb606ff53c98b392e07f32e6bb19",
    );
    assert.equal(serviceIdentityControlCommandDigest({
      ...identityCommand,
      audit: { ...audit, correlationId: "corr_retry_2" },
    }), serviceIdentityControlCommandDigest(identityCommand));
    assert.notEqual(serviceIdentityControlCommandDigest({
      ...identityCommand,
      workload: "different-worker",
    }), serviceIdentityControlCommandDigest(identityCommand));
    assert.equal(serviceIdentityControlCommandDigest({
      ...identityCommand,
      expiresAt: new Date(Number.NaN),
    } as unknown as ServiceIdentityControlCommand), null);
  });

  it("classifies new, replayed, conflicting and malformed idempotency records", () => {
    const digest = serviceIdentityControlCommandDigest(identityCommand)!;
    assert.equal(classifyServiceIdentityControlIdempotency(null, identityCommand), "new-command");
    assert.equal(classifyServiceIdentityControlIdempotency(digest, identityCommand), "replayed");
    assert.equal(classifyServiceIdentityControlIdempotency(
      "0".repeat(64), identityCommand,
    ), "idempotency-conflict");
    assert.equal(classifyServiceIdentityControlIdempotency("not-a-digest", identityCommand),
      "invalid-stored-digest");
    assert.equal(classifyServiceIdentityControlIdempotency(null, {
      ...identityCommand,
      expiresAt: new Date(Number.NaN),
    } as unknown as ServiceIdentityControlCommand), "invalid-command");
  });

  it("canonicalizes and fingerprints all four command actions independently", () => {
    const identityRevoke: ServiceIdentityControlCommand = {
      action: "service-identity.revoke",
      organizationId: "org_a",
      idempotencyKey: "idem_identity_revoke",
      expectedVersion: 4,
      identityId: "svc_1",
      audit,
    };
    const grantCreate: ServiceIdentityControlCommand = {
      action: "secret-consumer-grant.create",
      organizationId: "org_a",
      idempotencyKey: "idem_grant_create",
      expectedVersion: 0,
      grantId: "grant_1",
      secretId: "secret_1",
      serviceIdentityId: "svc_1",
      purpose: "invoice-processing",
      operations: ["use"],
      notBefore: new Date("2027-01-03T00:00:00.000Z"),
      expiresAt: new Date("2027-03-03T00:00:00.000Z"),
      audit,
    };
    const grantRevoke: ServiceIdentityControlCommand = {
      action: "secret-consumer-grant.revoke",
      organizationId: "org_a",
      idempotencyKey: "idem_grant_revoke",
      expectedVersion: 7,
      grantId: "grant_1",
      audit,
    };
    const commands: ServiceIdentityControlCommand[] = [
      identityCommand, identityRevoke, grantCreate, grantRevoke,
    ];

    const canonicalValues = commands.map((command) => canonicalServiceIdentityControlCommand(command));
    const digests = commands.map((command) => serviceIdentityControlCommandDigest(command));
    assert.equal(new Set(canonicalValues).size, 4);
    assert.equal(new Set(digests).size, 4);
    for (const command of commands) {
      assert.equal(isValidControlPlaneCommand(command), true);
      assert.match(serviceIdentityControlCommandDigest(command) ?? "", /^[a-f0-9]{64}$/);
      assert.equal(serviceIdentityControlCommandDigest({
        ...command,
        idempotencyKey: "different-lookup-key",
        audit: { ...command.audit, correlationId: "corr_retry_different" },
      } as ServiceIdentityControlCommand), serviceIdentityControlCommandDigest(command));
    }

    assert.notEqual(serviceIdentityControlCommandDigest({
      ...identityRevoke, identityId: "svc_other",
    }), serviceIdentityControlCommandDigest(identityRevoke));
    assert.notEqual(serviceIdentityControlCommandDigest({
      ...grantCreate, purpose: "different-purpose",
    }), serviceIdentityControlCommandDigest(grantCreate));
    assert.notEqual(serviceIdentityControlCommandDigest({
      ...grantCreate, notBefore: new Date("2027-01-04T00:00:00.000Z"),
    }), serviceIdentityControlCommandDigest(grantCreate));
    assert.notEqual(serviceIdentityControlCommandDigest({
      ...grantRevoke, grantId: "grant_other",
    }), serviceIdentityControlCommandDigest(grantRevoke));
  });

  it("rejects missing idempotency, mismatched tenant audit and invalid version", () => {
    assert.equal(isValidControlPlaneCommand({
      ...identityCommand, idempotencyKey: " ",
    }), false);
    assert.equal(isValidControlPlaneCommand({
      ...identityCommand, audit: { ...audit, organizationId: "org_b" },
    } as unknown as ServiceIdentityControlCommand), false);
    assert.equal(isValidControlPlaneCommand({
      ...identityCommand, expectedVersion: Number.MAX_SAFE_INTEGER + 1,
    } as unknown as ServiceIdentityControlCommand), false);
  });
});


describe("service identity control command execution gate", () => {
  it("does not call the persistence port when the actor lacks stepped-up authority", async () => {
    let calls = 0;
    const result = await executeServiceIdentityControlCommand({
      actor: { ...actor, assurance: "password" },
      command: identityCommand,
      now: new Date("2027-01-02T10:00:00.000Z"),
      port: { async applyAtomically() { calls += 1; return { status: "applied", resourceId: "svc_1", version: 1 }; } },
    });
    assert.deepEqual(result, { status: "denied" });
    assert.equal(calls, 0);
  });

  it("rejects audit actor substitution before reaching the persistence port", async () => {
    let calls = 0;
    const command = {
      ...identityCommand,
      audit: { ...audit, actorId: "different_user" },
    };
    const result = await executeServiceIdentityControlCommand({
      actor,
      command,
      now: new Date("2027-01-02T10:00:00.000Z"),
      port: { async applyAtomically() { calls += 1; return { status: "applied", resourceId: "svc_1", version: 1 }; } },
    });
    assert.deepEqual(result, { status: "invalid-command" });
    assert.equal(calls, 0);
  });

  it("passes an authorized, valid command to the atomic adapter exactly once", async () => {
    let calls = 0;
    const result = await executeServiceIdentityControlCommand({
      actor,
      command: identityCommand,
      now: new Date("2027-01-02T10:00:00.000Z"),
      port: { async applyAtomically(command) {
        calls += 1;
        assert.equal(command, identityCommand);
        return { status: "applied", resourceId: "svc_1", version: 1 };
      } },
    });
    assert.deepEqual(result, { status: "applied", resourceId: "svc_1", version: 1 });
    assert.equal(calls, 1);
  });
});
