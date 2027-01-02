import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isSecretUseAuthorized,
  type SecretConsumerGrant,
  type SecretUseAuthorizationInput,
  type ServiceIdentity,
} from "../domain/serviceIdentity.js";

const now = new Date("2027-01-02T10:00:00.000Z");

function fixture(): SecretUseAuthorizationInput {
  const service: ServiceIdentity = {
    id: "svc_github_runtime",
    organizationId: "org_a",
    workload: "github-integration-runtime",
    status: "active",
    authenticatedAt: new Date("2027-01-02T09:59:00.000Z"),
    expiresAt: new Date("2027-01-02T10:05:00.000Z"),
    proofType: "test-only",
    proofId: "proof-fixture-1",
  };
  const grant: SecretConsumerGrant = {
    id: "grant_1",
    organizationId: "org_a",
    secretId: "secret_1",
    serviceIdentityId: "svc_github_runtime",
    purpose: "github.installation-token",
    operations: ["use"],
    status: "active",
    notBefore: new Date("2027-01-02T09:00:00.000Z"),
    expiresAt: new Date("2027-01-02T11:00:00.000Z"),
    version: 1,
  };
  return {
    service,
    request: {
      secretId: "secret_1",
      purpose: "github.installation-token",
      operation: "use",
    },
    grant,
    now,
  };
}

describe("service identity and secret consumer grant policy", () => {
  it("allows only an active, unexpired identity with an exact active grant", () => {
    assert.equal(isSecretUseAuthorized(fixture()), true);
  });

  it("denies a revoked or expired service identity", () => {
    const revoked = fixture();
    revoked.service.status = "revoked";
    assert.equal(isSecretUseAuthorized(revoked), false);

    const expired = fixture();
    expired.service.expiresAt = new Date(now.getTime());
    assert.equal(isSecretUseAuthorized(expired), false);
  });

  it("denies a missing, revoked, not-yet-valid, or expired grant", () => {
    const missing = fixture();
    missing.grant = null;
    assert.equal(isSecretUseAuthorized(missing), false);

    const revoked = fixture();
    revoked.grant!.status = "revoked";
    assert.equal(isSecretUseAuthorized(revoked), false);

    const future = fixture();
    future.grant!.notBefore = new Date(now.getTime() + 1);
    assert.equal(isSecretUseAuthorized(future), false);

    const expired = fixture();
    expired.grant!.expiresAt = new Date(now.getTime());
    assert.equal(isSecretUseAuthorized(expired), false);
  });

  it("denies cross-organization, cross-secret, cross-service, and cross-purpose grants", () => {
    const organization = fixture();
    organization.grant!.organizationId = "org_b";
    assert.equal(isSecretUseAuthorized(organization), false);

    const secret = fixture();
    secret.grant!.secretId = "secret_other";
    assert.equal(isSecretUseAuthorized(secret), false);

    const service = fixture();
    service.grant!.serviceIdentityId = "svc_other";
    assert.equal(isSecretUseAuthorized(service), false);

    const purpose = fixture();
    purpose.grant!.purpose = "github.webhook-verification";
    assert.equal(isSecretUseAuthorized(purpose), false);
  });

  it("denies grants without the exact use operation or a valid version", () => {
    const operation = fixture();
    operation.grant!.operations = [];
    assert.equal(isSecretUseAuthorized(operation), false);

    const version = fixture();
    version.grant!.version = 0;
    assert.equal(isSecretUseAuthorized(version), false);
  });

  it("fails closed for malformed time and blank request or identity fields", () => {
    const invalidNow = fixture();
    invalidNow.now = new Date(Number.NaN);
    assert.equal(isSecretUseAuthorized(invalidNow), false);

    const blankPurpose = fixture();
    blankPurpose.request.purpose = " ";
    assert.equal(isSecretUseAuthorized(blankPurpose), false);

    const blankIdentity = fixture();
    blankIdentity.service.id = " ";
    assert.equal(isSecretUseAuthorized(blankIdentity), false);
  });
});
