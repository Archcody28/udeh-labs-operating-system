# ADR 0021 - Secret Storage, Authorization, and Vault Lifecycle (Stage 4E)

**Status:** Proposed  
**Date:** 2027-01-01  
**Phase:** 4E (extends ADR 0019 and ADR 0020)

## 1. Context and repository evidence

The committed `main` baseline at `109f00756e75e76ceb404556d8be69229df5bdbc` contains:

- `domain/integrationSecrets.ts`: an in-memory `EnvSecretVault`, plus an unrestricted exported `setSecretVault()` setter.
- `domain/integrationLifecycle.ts`: stores the string `installation:<installationId>` as a credential value. This is a placeholder, not evidence of a real provider installation token.
- `domain/authorization.ts`: integration permissions exist; secret-specific permissions do not.
- `docs/adr/0019-integrations-architecture.md` and `docs/adr/0020-provider-seam-github-adapter.md`: define credential references and the provider boundary, but do not provide a production encrypted secret store.

The local untracked SecretVault files described in the Stage 4E.12 review are not part of this ADR's committed baseline and are not accepted as implementation evidence.

## 2. Decision status and scope

This ADR is **Proposed**, not Accepted. It establishes the architecture that implementation must satisfy. It does not authorize applying a migration, enabling production secret storage, or selecting a cloud KMS vendor.

This ADR extends ADR 0019 and ADR 0020. If accepted, it supersedes only their use of `EnvSecretVault` as the production credential-storage implementation. The provider-neutral integration boundary and credential-reference model remain in force.

## 3. Security boundaries

### 3.1 Two distinct operations

- **Metadata read** returns a metadata-only projection: identifier, reference, scope, status, version, timestamps, and safe descriptive fields. It never returns plaintext, ciphertext, nonce, authentication tag, or wrapped DEK.
- **Secret use** is the only operation that can release plaintext to an explicitly authorized server-side consumer. It requires an authenticated principal, verified organization membership for organization-scoped secrets, the applicable `secret.use` permission, active secret status, and a successful audit decision.

A metadata-read permission must never imply plaintext access. No generic `get(ref)` method may expose plaintext without an explicit authorization context.

### 3.2 Permission model

Add canonical permissions to the central RBAC model; do not create a parallel authorization system:

- `secret.read`: metadata-only access.
- `secret.create`: create a secret in an authorized scope.
- `secret.use`: retrieve plaintext for an approved server-side use.
- `secret.rotate`: create a new secret version or rewrap a DEK.
- `secret.revoke`: immediately deny future use.
- `secret.delete`: perform the separately governed deletion/retention operation.

All permissions default-deny. The proposed least-privilege grant baseline is:

| Permission | Proposed principal / role grant | Boundary |
|---|---|---|
| `secret.read` | Organization owner and admin | Metadata only, organization scope |
| `secret.create` | Organization owner and admin | Organization scope; no plaintext read-back |
| `secret.rotate` | Organization owner only initially | Organization scope; step-up verifier required before enabling |
| `secret.revoke` | Organization owner only initially | Organization scope; immediate deny-use behavior |
| `secret.delete` | No role grant initially | Disabled until retention and deletion policy are approved |
| `secret.use` | No human or AI role grant by default | Narrow server-side service principal / consumer grant, scoped to one organization, secret reference, and purpose |

This is a proposed baseline, not an accepted product policy. It deliberately does not infer that an owner/admin who can manage integration configuration should automatically receive plaintext provider credentials. Any exception requires explicit review and tests. The existing `AuthPrincipal.kind` includes `system`, but the current principal model does not yet define a verifiable service identity or per-secret consumer grant; that mechanism must be designed before `secret.use` can be enabled. Platform-scoped secrets require a separate platform authorization policy; organization membership alone must never grant platform access.

Authorization must be evaluated at the application/use-case boundary using the existing principal and server-resolved `TenantContext`. A caller-supplied organization ID or a fabricated capability object is not authorization evidence. Internal capabilities may protect implementation plumbing, but they cannot replace RBAC checks.

### 3.3 Step-up

Do not claim step-up protection for secret rotation, revocation, or deletion until a real MFA/TOTP/WebAuthn verifier is implemented and wired to session elevation. The existing step-up hook is intentionally abstract. Until then, high-risk operations must remain unavailable or use an explicitly approved alternative control; setting `principal.assurance` by convention is prohibited.

## 4. Vault and composition architecture

- Define one provider-neutral `SecretProvider` / vault contract at the domain boundary.
- Domain and integration lifecycle code depend on the interface, not on a concrete database or KMS adapter.
- Construct dependencies in the application composition root. Initialization must be explicit, validated, atomic, and completed before the HTTP server accepts requests.
- Remove unrestricted runtime replacement such as public `setSecretVault()`. Do not expose a privileged bootstrap function that arbitrary application modules can call.
- Do not rely on TypeScript `private`, exported symbols, module naming, or hidden functions as a sandbox against malicious code executing in the same Node process. The security boundary is the authenticated application/use-case API and process/deployment boundary.
- Production startup must fail closed if the configured production key provider, key identifiers, database dependencies, or required audit dependencies are absent or invalid. No production fallback to environment-variable or in-memory plaintext storage.
- A development-only key provider may be used only in explicitly non-production environments and must be impossible to enable when production mode is active.

## 5. Encryption and key management

The proposed baseline is envelope encryption:

1. Generate a fresh cryptographically random 256-bit DEK for each secret version.
2. Encrypt plaintext with AES-256-GCM and a unique 96-bit nonce.
3. Bind immutable secret identity, scope/tenant identity, and version into canonical additional authenticated data (AAD).
4. Wrap the DEK using a configured KMS/KEK provider. Persist ciphertext, nonce, tag, wrapped DEK, and key-version identifier; never persist plaintext DEKs.
5. On use, verify the stored key version is recognized, unwrap the DEK, authenticate/decrypt, and fail closed on every error.

The cryptographic implementation requires independent review and adversarial tests before acceptance. A production KMS adapter and operational key lifecycle are mandatory before production use. The cloud KMS vendor is deliberately unresolved in this ADR; it must be selected in a separate decision after deployment, residency, IAM, cost, recovery, and rotation requirements are documented.

Key rotation must distinguish:
- **KEK rotation / DEK rewrap:** rewrap existing DEKs under a new KEK version without changing secret plaintext.
- **Secret value rotation:** replace the plaintext with a new value and new DEK/version.

Both operations require authorization, audit, concurrency control, and recoverable failure handling.

## 6. Persistence and tenant isolation

- Store secret metadata separately from encrypted version material.
- Organization-scoped records must carry a non-null organization FK; platform-scoped records must have a null organization ID. Enforce the invariant in the database.
- Every organization-scoped lookup and mutation must be tenant-scoped in SQL and authorized using server-resolved context.
- Revoked or deleted secrets must be rejected before decryption. Revocation must take effect immediately at the authoritative metadata layer.
- Version creation and current-version advancement must be atomic and concurrency-safe. Use row locking or an equivalent conditional optimistic update with a verified affected-row count.
- Repository APIs must make required transaction boundaries explicit and difficult to bypass. Follow the repository's existing transaction convention: use-case-level `withTransaction(tx)`; do not hide transactions inside single-row repositories.
- Add database constraints and indexes for uniqueness, version integrity, tenant scope, status, and key-version maintenance queries as justified by actual access patterns.
- Retention timestamps and expiration are policy decisions; do not add columns without defining their semantics and enforcement.

## 7. External operations and consistency

Never hold a PostgreSQL transaction open across a network/KMS/provider call. A database transaction cannot atomically commit an external KMS or provider side effect.

Use a transactional outbox or a recoverable operation/saga for workflows that span database state and external systems. The authoritative secret status must deny use immediately when revocation is requested; asynchronous cleanup may follow and must be retryable, idempotent, observable, and auditable.

The integration lifecycle must not store placeholder strings as if they were real provider credentials. A real provider token may be persisted only after the provider adapter has actually obtained it through an authorized flow. Until that flow exists, the integration credential must remain explicitly unavailable rather than silently treating an installation identifier as a token.

## 8. Audit and plaintext handling

Audit create, metadata read where policy requires it, use/denial, rotation, rewrap, revocation, deletion, and administrative key operations. Audit records must contain actor, principal type, organization/platform scope, correlation ID, target/version, result, and safe reason codes. They must never contain plaintext, DEKs, wrapped-key material, access tokens, or raw provider responses.

Plaintext should exist only for the minimum duration and scope required by the authorized operation. Avoid returning it to HTTP clients or AI agents by default. Consumers should receive narrowly scoped server-side access; zeroization of JavaScript buffers is best-effort and must not be represented as guaranteed memory erasure.

## 9. Required verification before acceptance

At minimum, automated tests must prove:

- Org A cannot read metadata or use Org B's secret.
- Metadata permission never returns plaintext or encrypted payload fields.
- Missing `secret.use` denies plaintext retrieval even when the caller can read metadata.
- Platform and organization scopes cannot be crossed.
- Revoked, deleted, expired, or unknown-version secrets cannot be decrypted.
- Ciphertext, tag, nonce, AAD, wrapped DEK, and key-version tampering fail closed.
- Missing production KMS configuration prevents startup; no plaintext fallback occurs.
- Duplicate or partial initialization fails loudly and cannot register an incomplete provider.
- Concurrent version creation/rotation cannot lose or overwrite a version.
- KMS/provider outages and DB failures produce recoverable, idempotent workflow states.
- Audit failures follow an explicitly documented fail-closed policy for secret use and never leak secret material.
- Integration code cannot replace the active provider at runtime.
- No secret plaintext appears in logs, audit rows, API projections, test snapshots, or error messages.

Unit tests alone are insufficient. Include repository integration tests against PostgreSQL and adversarial use-case tests with real authorization evaluation.

## 10. Implementation sequence after ADR acceptance

1. Confirm permission names and role grants with the canonical role-surface policy.
2. Define the provider interface and typed metadata/use result contracts.
3. Implement and independently review crypto primitives and KMS provider contract.
4. Implement schema and tenant-scoped repository operations with concurrency guarantees.
5. Implement use cases with centralized authorization and audit.
6. Wire the provider once through the composition root and remove unsafe mutable replacement.
7. Implement recoverable integration lifecycle workflows; remove placeholder credential handling.
8. Add unit, PostgreSQL integration, adversarial, failure-injection, and startup tests.
9. Select and configure a production KMS in a separate accepted decision before production enablement.

## 11. KMS provider decision and deployment dependency

**Decision:** Keep the domain-facing KMS contract provider-neutral. Do not select or embed AWS KMS, Google Cloud KMS, Azure Key Vault, or another vendor in the domain or persistence layers at this stage.

Repository evidence shows that no production hosting platform or deployment environment has been selected: `infra/README.md` describes the infrastructure boundary as documentation-only and says no environment exists yet; ADR 0012 explicitly leaves the deployment platform provider-neutral. Selecting a vendor before the hosting platform and workload identity model are known would create an unsupported infrastructure dependency.

Implementation may define and test a narrow KMS adapter contract and deterministic test double. It must not claim production readiness or enable production secret storage until a separate accepted deployment/KMS decision selects the provider, region/residency, workload identity mechanism, key policy, recovery model, and operational ownership. Production startup must fail closed when that real provider is not configured. Static credentials embedded in source, images, or committed configuration are prohibited.

## 12. Open questions required for acceptance

- Which production KMS provider and deployment identity model will be used after the hosting platform is selected?
- Are platform-scoped secrets required in the first release, and which platform principals may use them?
- Which roles receive metadata-read, create, use, rotate, revoke, and delete permissions?
- What are the retention, deletion, and expiry semantics?
- What is the approved fail-closed behavior if audit persistence is unavailable during secret use?
- Which provider credential acquisition flow will replace the current installation-ID placeholder?

Until these questions are resolved, this ADR remains Proposed and production secret-vault implementation remains blocked.

## 13. Service identity and per-secret consumer authorization

### 13.1 Current runtime evidence

The current committed runtime has human session authentication, not an authenticated service-to-service identity mechanism:

- `auth/guards.ts` authenticates Bearer/cookie tokens through `AuthService.principalForToken()`; that path loads a user-backed session and issues a human principal.
- `auth/provider.ts` defines credential verification for the local password provider. It does not define service credentials, workload assertions, mTLS identity, or service-principal verification.
- `AuthPrincipal.kind` and `TenantContext.principalType` include the string `system`, but no verifier establishes who a system principal is or what workload it represents.
- Agent routes authenticate the human caller and use that caller's principal for agent operations. An agent run ID is not proof of a separately authenticated workload.
- The notification worker can run in-process or separately, but the current worker configuration does not establish a service identity for secret use.
- `integrationLifecycle.connect()` stores `installation:<installationId>` as a vault value. This is not a provider token.
- `GitHubAdapter.call()` invokes `resolveInstallationToken()` but does not pass the resulting token to the provider transport; the token is discarded. The current adapter therefore does not demonstrate authenticated GitHub API calls using a retrieved installation token.

These are implementation gaps, not evidence that the platform already has a trusted service principal.

### 13.2 Decision: separate authentication from authorization grants

Do not add a public HTTP route that accepts `kind: "system"`, a service name, organization ID, or consumer ID and converts those caller-supplied values into a trusted principal.

Do not treat any of the following as service authentication:
- `AuthPrincipal.kind === "system"` by itself;
- a caller-supplied `TenantContext`, organization ID, actor ID, service ID, or purpose;
- an exported constructor, setter, symbol, or function name containing "trusted" or "internal";
- an agent run ID or an integration installation ID.

Service authentication and secret authorization are separate checks:

1. A **service identity verifier** validates cryptographic or platform-backed proof and returns a server-constructed service identity. The proof mechanism must be selected to match the actual deployment and trust boundary (for example, platform workload identity, mTLS, or a signed short-lived assertion). Static shared bearer secrets and caller-asserted identity fields are not an acceptable default.
2. A **consumer grant** authorizes that verified identity to use one specific secret for one explicit purpose within one organization. Authentication alone never grants secret access.
3. The secret-use application service checks the current grant and secret state immediately before decrypting. It derives tenant and actor attribution from verified server-side context, never from the request body.
4. The audit event records the verified service identity, organization, secret/version reference, purpose, correlation ID, and result without recording credential material.

Keep the verifier provider-neutral at the domain boundary. Do not choose a concrete workload identity protocol or deployment vendor until the hosting platform and process topology are selected. Until a real verifier is implemented and wired, no service principal may be accepted for production secret use.

### 13.3 Consumer grant contract

The authorization model must support an explicit grant with at least these immutable or validated attributes:

- grant ID;
- organization ID (required for organization-scoped secrets);
- secret ID (not a caller-selected free-form reference);
- verified service identity ID;
- exact purpose / consumer operation;
- allowed operation set (initially only the minimum required use operation);
- status (active or revoked);
- validity window / expiry;
- created-by principal and creation timestamp;
- revoked-by principal, revocation timestamp, and safe reason code when revoked;
- optimistic version or equivalent concurrency control.

A grant must not be wildcarded across all secrets, all organizations, or all purposes by default. The effective authorization decision must match all of organization, secret, verified service identity, purpose, operation, active status, and validity window. The authoritative grant and secret status must be rechecked on every use; do not rely solely on a long-lived in-memory authorization cache. Revocation must deny subsequent uses immediately at the authoritative persistence boundary.

A human owner may create or revoke a grant only through an explicitly authorized management use case. That management permission does not confer plaintext access. Grant creation must validate that the human has authority over the secret's organization and that the target service identity is registered for that same organization. Cross-organization grants are prohibited. Platform-scoped secrets require a distinct platform grant and verifier policy; organization grants cannot authorize them.

### 13.4 Runtime and API boundaries

- Do not add `secret.use` to any human or agent role in the RBAC matrix.
- Do not expose plaintext through a normal HTTP response, agent tool result, metadata endpoint, or generic vault `get(ref)` method.
- The consumer API must accept a typed, server-verified identity/context and a secret ID plus purpose. It must not accept a fabricated grant object as proof.
- Internal calls may pass an opaque request context produced by the verifier/composition boundary, but TypeScript visibility or object opacity is not a security sandbox against arbitrary code executing in the same Node process. If untrusted plugins or agents execute arbitrary code, isolate them in a separate process/runtime and communicate through an authenticated narrow API.
- The secret-use operation must validate grant and secret status, enforce the grant's exact purpose, append the required audit decision, then decrypt and hand plaintext only to the narrowly scoped server-side consumer. The final ordering and audit failure behavior must be made explicit in the implementation contract before use is enabled.
- Provider adapters must not receive unrestricted vault access. They receive only the credential needed for the specific provider operation, through the authorized consumer path, and must not log or persist it.
- A provider adapter must attach the retrieved token to the provider request using the provider's documented authentication mechanism. A token resolver whose result is discarded is not an authenticated provider integration.

### 13.5 Required adversarial tests

Add tests proving that:
- a client cannot become a service by setting `kind: "system"` or supplying service identity fields;
- an unverified or expired service assertion is rejected;
- a valid service identity without a matching grant is denied;
- a grant for another organization, secret, purpose, or operation is denied;
- revoked/expired grants and revoked secrets are denied on the next use;
- a grant cannot be used by another service identity;
- an agent run cannot be substituted for a service identity;
- a human with metadata/create/rotate/revoke authority cannot obtain plaintext unless a separately reviewed policy explicitly permits it;
- a provider adapter cannot read arbitrary secrets or bypass the grant check;
- service identity and grant revocation take effect despite stale process-local state;
- audit records identify the verified service actor and contain no plaintext or token material.

Until the deployment identity verifier and grant enforcement are implemented and tested, `secret.use` remains disabled. The current in-process `system` label is not an interim substitute.

## 14. Provider-neutral service identity and secret-use contracts

This section defines the application contract, not a selected wire protocol or production implementation. It is intentionally independent of AWS, Azure, Google Cloud, a particular container platform, or a particular mTLS library.

### 14.1 Separate identity types

Do not overload `AuthPrincipal` for service workloads. It is currently a user-session principal and is issued by the human authentication path. Keep it for human and agent authorization. Introduce a distinct service identity model when implementation begins:

```ts
type ServiceIdentity = {
  id: string;                 // stable server-registered identity ID
  organizationId: string;     // tenant binding established by verifier/registry
  workload: string;           // registered workload name, not caller authority
  status: "active" | "revoked";
  authenticatedAt: string;
  expiresAt: string;
  proofType: string;          // verifier's normalized mechanism identifier
  proofId: string;            // safe assertion/certificate identifier; never raw proof
};

type VerifiedServiceIdentity = {
  readonly identity: ServiceIdentity;
  // Runtime-created evidence; never accepted from request JSON or persisted as authority.
  readonly verification: unique symbol;
};
```

The sample is conceptual. A TypeScript symbol or branded type is compile-time plumbing only; it is not cryptographic proof and does not defend against arbitrary malicious code in the same process. Runtime construction must be confined to the verifier/composition boundary, and all authoritative identity fields must be loaded or checked against trusted registration data.

A service identity is organization-bound in this initial design. One workload that serves multiple organizations must authenticate once and obtain a distinct, explicitly tenant-bound authorization context for each operation. A caller must not choose or switch the organization merely by changing a request field. Platform-level workloads and platform secrets require a separately designed platform identity and policy; do not represent them as organization services with a null tenant.

### 14.2 Verifier interface

The implementation should expose a narrow provider-neutral contract equivalent to:

```ts
interface ServiceIdentityVerifier {
  verify(input: ServiceProofInput): Promise<VerifiedServiceIdentity>;
}

type ServiceProofInput = {
  request: IncomingMessage;
  audience: string;
  correlationId: string;
};
```

The concrete `ServiceProofInput` must be adapted to the selected mechanism. The interface must not require raw credentials to be copied into logs, audit metadata, domain events, or general-purpose application objects. If the mechanism uses a certificate, assertion, or platform token, validate its issuer/trust chain, audience, subject/workload binding, tenant binding, expiry, and replay protections as applicable. Then resolve the stable identity against the service registry and reject inactive or mismatched registrations.

The verifier must:
- fail closed on missing, malformed, expired, untrusted, wrong-audience, replayed, or revoked proof;
- reject identity claims that do not match the registered service identity and organization;
- use bounded clock-skew rules and short-lived proof where the selected mechanism supports it;
- avoid accepting a caller-selected service ID as proof;
- return only normalized identity metadata, never the raw credential;
- be injected once by the application composition root and have no public runtime replacement setter;
- expose a deterministic fake only in tests, with production configuration rejecting test verifiers.

The HTTP request adapter is only one possible proof transport. Internal workers may use a different verifier adapter appropriate to their deployment identity. Do not forward an end-user session token as service proof.

### 14.3 Consumer-grant and authorization interfaces

Use separate interfaces for persistence and policy evaluation. Conceptually:

```ts
type SecretUseRequest = {
  secretId: string;
  purpose: string;
  operation: "use";
};

interface ServiceIdentityRepository {
  findActive(identityId: string): Promise<ServiceIdentity | null>;
}

interface SecretConsumerGrantRepository {
  findMatchingActive(input: {
    organizationId: string;
    secretId: string;
    serviceIdentityId: string;
    purpose: string;
    operation: "use";
    now: Date;
  }): Promise<SecretConsumerGrant | null>;
}

interface SecretUseService {
  withSecret<T>(
    service: VerifiedServiceIdentity,
    request: SecretUseRequest,
    consume: (plaintext: string) => Promise<T>
  ): Promise<T>;
}
```

These are contract sketches, not code to copy without adapting to the repository's TypeScript conventions. The repository implementations must tenant-scope every query and verify that the secret belongs to the same organization as the verified service identity. The grant lookup must match all fields exactly and check both grant and secret status. The service must not accept a caller-created grant or a raw organization ID as authorization evidence.

The callback form is preferred over returning plaintext to general application code. It does not create a sandbox, but it narrows the intended exposure and discourages accidental serialization or long-lived storage. Consumers must not return plaintext, include it in thrown errors, attach it to telemetry, or pass it to AI tools.

### 14.4 Required authorization sequence

The secret-use path must follow this order:

1. Verify the workload proof and audience.
2. Resolve the registered service identity and confirm it is active and tenant-bound.
3. Validate the requested purpose and operation against a strict allowlist for that consumer.
4. Load the secret metadata and matching active grant using organization, secret, identity, purpose, operation, and validity predicates.
5. Reject if the secret or grant is inactive, expired, mismatched, or outside scope.
6. Append a durable, redacted authorization-attempt audit record. If the audit write fails, do not release plaintext.
7. Retrieve encrypted material and unwrap/decrypt outside any open PostgreSQL transaction.
8. Recheck authoritative secret/grant revocation state immediately before invoking the consumer callback. This final check defines the authorization point for the use operation; an operation already authorized at that point may complete if a revocation commits afterward, while every later operation must be denied.
9. Invoke the narrowly scoped consumer callback. Do not expose the plaintext in the callback result, audit metadata, logs, or response.
10. Record a safe completion/failure outcome. Failure to write the required pre-release audit record must always deny release; failure to write a post-operation outcome must raise an operational alert and leave the pre-release attempt record intact.

Do not hold a database transaction open across KMS or provider calls. The final recheck narrows the revocation race without pretending a database transaction can atomically cover an external KMS call. Document and test this authorization-point behavior explicitly.

### 14.5 Service registration and grant lifecycle

Service registration is an administrative control-plane operation, not a self-service action by an unverified workload. A service identity record must be created through a trusted provisioning process and include its organization, stable workload identity, accepted proof binding, status, and lifecycle timestamps. The provisioning mechanism is still deployment-dependent and remains an open decision.

For the first implementation:
- no public API creates a service identity;
- no wildcard service registration or organization-wide secret grant;
- grant creation and revocation are human control-plane operations subject to the proposed owner-only policy and step-up requirement where applicable;
- grant creation requires the target service to be active and registered to the same organization as the secret;
- grant revocation is a durable status change and must be checked on every secret use;
- service revocation invalidates all its grants for subsequent uses;
- identity proof rotation/rebinding must be an explicit audited lifecycle operation, not an implicit update during authentication;
- no service identity may be silently recreated under the same ID after revocation.

The database design must use foreign keys and uniqueness constraints to prevent cross-organization references and duplicate active registrations for the same proof binding. Exact table and index definitions belong in the implementation design after the verifier mechanism and service lifecycle are agreed.

### 14.6 First implementation boundary

Do not implement a generic service-to-service authentication platform as part of the first vault slice. Implement only what the selected first consumer requires:

- one registered service identity;
- one verifier adapter for the chosen deployment trust mechanism;
- one organization-scoped secret consumer grant;
- one exact purpose string and operation;
- one provider operation that consumes the credential through `SecretUseService`;
- one audited revocation path;
- adversarial tests for the identity, tenant, grant, purpose, and revocation boundaries.

The first consumer should be the GitHub integration runtime only after the installation-token acquisition flow is corrected. The current adapter's discarded token and the lifecycle's installation-ID placeholder must be fixed as separate integration correctness work; they must not be hidden by the vault abstraction.

### 14.7 Decisions intentionally deferred

The following choices cannot be made responsibly from the current repository because no production hosting platform or workload trust configuration is selected:

- workload identity proof protocol and issuer;
- audience naming and trust-root distribution;
- whether API and worker run in one process, separate processes, or separate deployments;
- service registration/provisioning operator and recovery process;
- platform-scoped identity and secret authorization;
- exact proof rotation and emergency revocation procedures.

These are deployment and operational decisions. The provider-neutral contract above is the stable application boundary until those facts are known.
