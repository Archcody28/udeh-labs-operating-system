import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  canAdministerServiceIdentity,
  type ServiceIdentityControlAction,
} from "../domain/serviceIdentityControlPlane.js";
import type { AuthPrincipal } from "../domain/principal.js";

const now = new Date("2027-01-02T10:00:00.000Z");
const actions: ServiceIdentityControlAction[] = [
  "service-identity.register",
  "service-identity.revoke",
  "secret-consumer-grant.create",
  "secret-consumer-grant.revoke",
];

function actor(overrides: Partial<AuthPrincipal> = {}): AuthPrincipal {
  return {
    kind: "human",
    subjectId: "user_owner",
    assurance: "stepped-up",
    memberships: [{ organizationId: "org_a", role: "owner", status: "active" }],
    correlationId: "corr_control_plane_1",
    ...overrides,
  };
}

function allowed(action: ServiceIdentityControlAction, principal: AuthPrincipal | null = actor()): boolean {
  return canAdministerServiceIdentity({ actor: principal, organizationId: "org_a", action, now });
}

describe("service identity control-plane authorization", () => {
  it("allows a stepped-up owner for each explicitly supported control action", () => {
    for (const action of actions) assert.equal(allowed(action), true, action);
  });

  it("allows a stepped-up organization admin", () => {
    const admin = actor({
      subjectId: "user_admin",
      memberships: [{ organizationId: "org_a", role: "admin", status: "active" }],
    });
    assert.equal(allowed("secret-consumer-grant.create", admin), true);
  });

  it("denies missing, anonymous, agent, and system actors", () => {
    assert.equal(allowed("service-identity.register", null), false);
    assert.equal(allowed("service-identity.register", actor({ assurance: "none" })), false);
    assert.equal(allowed("service-identity.register", actor({ kind: "agent" })), false);
    assert.equal(allowed("service-identity.register", actor({ kind: "system" })), false);
  });

  it("denies actors without step-up assurance", () => {
    assert.equal(allowed("service-identity.revoke", actor({ assurance: "password" })), false);
  });

  it("denies non-admin roles, suspended memberships, and removed memberships", () => {
    for (const role of ["manager", "developer", "support", "auditor", "unknown"]) {
      const principal = actor({ memberships: [{ organizationId: "org_a", role, status: "active" }] });
      assert.equal(allowed("service-identity.register", principal), false, role);
    }
    for (const status of ["suspended", "removed"] as const) {
      const principal = actor({ memberships: [{ organizationId: "org_a", role: "owner", status }] });
      assert.equal(allowed("service-identity.register", principal), false, status);
    }
  });

  it("denies cross-organization and missing membership", () => {
    const principal = actor({
      memberships: [{ organizationId: "org_b", role: "owner", status: "active" }],
    });
    assert.equal(allowed("secret-consumer-grant.revoke", principal), false);
    assert.equal(canAdministerServiceIdentity({
      actor: actor(), organizationId: " ", action: "service-identity.register", now,
    }), false);
  });

  it("denies malformed time and missing correlation context", () => {
    assert.equal(canAdministerServiceIdentity({
      actor: actor(), organizationId: "org_a", action: "service-identity.register",
      now: new Date(Number.NaN),
    }), false);
    assert.equal(allowed("service-identity.register", actor({ correlationId: "" })), false);
  });
});
