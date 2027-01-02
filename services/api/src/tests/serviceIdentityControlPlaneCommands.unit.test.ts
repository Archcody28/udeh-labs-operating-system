import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AuthPrincipal } from "../domain/principal.js";
import {
  controlPlaneAuditContext,
  isValidControlPlaneCommand,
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
    }), false);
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

  it("rejects missing idempotency, mismatched tenant audit and invalid version", () => {
    assert.equal(isValidControlPlaneCommand({
      ...identityCommand, idempotencyKey: " ",
    }), false);
    assert.equal(isValidControlPlaneCommand({
      ...identityCommand, audit: { ...audit, organizationId: "org_b" },
    }), false);
    assert.equal(isValidControlPlaneCommand({
      ...identityCommand, expectedVersion: Number.MAX_SAFE_INTEGER + 1,
    }), false);
  });
});
