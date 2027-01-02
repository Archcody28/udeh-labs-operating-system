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

## 15. GitHub App credential lifecycle (corrected)

This section resolves the GitHub credential-acquisition question for the first integration consumer. It supersedes any implication in ADR 0020 or earlier sections of this ADR that an installation ID is itself a credential, that a long-lived installation token should be stored as the integration's durable secret, or that a single installation-token resolver is sufficient for every GitHub API endpoint.

### 15.1 Credential classes and ownership

A GitHub App integration has distinct identity and credential classes:

- **GitHub App ID:** public application identifier; configuration, not a secret.
- **GitHub App private key:** long-lived signing credential used only by the server-side App authenticator to create short-lived App JWTs. Treat it as a platform-scoped secret, not an organization-owned installation credential.
- **Installation ID:** provider-issued identifier for an installation. It is not secret material and must never be stored in the vault or represented as a token.
- **Installation access token:** short-lived bearer credential minted for one installation. It is runtime credential material, not a durable integration credential. GitHub documents a one-hour expiry; do not persist it as the long-lived integration secret.
- **Webhook secret:** separate signing secret used only to verify webhook deliveries. It is not an API access token and must not be reused as one.

The platform GitHub App private key must be provisioned through the eventual platform secret/KMS boundary. It must not be supplied by an organization administrator through integration config, returned by an API, or exposed to an agent. Because no production hosting platform or KMS has been selected, no production private-key loading implementation is authorized yet.

### 15.2 Installation authorization and token issuance

The connection workflow must prove that the selected installation belongs to the configured GitHub App and that the initiating UdehLabs organization intended to connect it.

1. Begin a GitHub App installation flow from an authenticated, authorized UdehLabs user. Create a high-entropy, short-lived, single-use state value bound server-side to the initiating user, organization, integration, and expiry. Validate state on return; never accept an installation ID alone as proof of user intent.
2. Receive the installation ID from GitHub's installation callback/setup flow. Treat all callback parameters as untrusted until validated.
3. The server-side GitHub App authenticator creates a short-lived App JWT using the configured App ID and private key.
4. Use that App JWT to call `GET /app/installations/{installation_id}` and validate that GitHub recognizes the installation for this App. GitHub's endpoint documentation explicitly requires a JWT; an installation access token is not accepted for this endpoint.
5. Use the App JWT to call `POST /app/installations/{installation_id}/access_tokens`. Request only the repository IDs and permissions needed by the approved UdehLabs integration capability where the API permits narrowing. Validate the response shape, token, permissions, and expiry before accepting it.
6. Persist only the installation ID, normalized account/installation metadata, credential reference if one is actually required by the selected secret architecture, and lifecycle/version metadata. Do not persist the returned installation access token as a durable credential.
7. Complete the UdehLabs integration state transition and audit record only after the installation has been verified and token issuance has succeeded. The installation ID alone must not move an integration to connected.

The GitHub App JWT is for App-authenticated endpoints such as installation lookup and installation-token creation. The installation access token is for installation-authorized resource API calls. These credentials are not interchangeable.

### 15.3 Runtime token use and renewal

- The GitHub adapter must acquire an installation access token through a dedicated App-authentication/token-issuer contract, then attach it to every installation-authorized provider request as `Authorization: Bearer <installation-token>`.
- The adapter must not discard the resolved token. The provider transport contract must support authenticated requests without exposing token material outside the adapter/token issuer boundary.
- The installation token may be held in a bounded process-local cache keyed by installation ID until shortly before its provider-reported expiry. The cache is an optimization only: cache misses and expired entries must mint a fresh token. Never assume a fixed token length or hard-code a one-hour cache duration when the response supplies `expires_at`.
- On an authentication failure, invalidate the cached token and permit at most one controlled re-mint/retry for an otherwise safe read. Do not loop indefinitely or retry authorization failures.
- On disconnect/revocation, mark the integration unavailable immediately and invalidate process-local cached tokens. Provider-side token revocation, if implemented, is a separate external operation with recoverable failure handling; local authorization must not depend on it succeeding.
- Do not log, audit, serialize, return, or include tokens in thrown errors. Never include them in provider response objects, metrics labels, tracing attributes, snapshots, or agent results.
- If process-local caching is later replaced by distributed caching, that cache becomes a sensitive credential store and must receive a separate threat-model and storage decision. Do not introduce it implicitly.

### 15.4 Provider contract and endpoint separation

The implementation must distinguish App-authenticated operations from installation-authenticated operations. A single callback named `resolveInstallationToken` is not a complete authentication design.

The GitHub-specific adapter boundary should have explicit responsibilities equivalent to:

- an App authenticator that signs/obtains an App JWT and validates an installation using App-authenticated endpoints;
- an installation-token issuer that exchanges the App JWT plus installation ID for a validated, expiring installation token;
- an installation API transport that attaches the installation token to allowed resource requests;
- a narrow provider adapter that normalizes only the provider data required by the domain.

Do not move GitHub JWT signing, private-key handling, token response parsing, or GitHub authorization headers into the provider-neutral domain interface. Do not let callers provide arbitrary authorization headers or raw tokens. App-level endpoints must use App JWT; installation resource endpoints must use installation tokens. Operations that require user-to-server OAuth identity must be modeled separately rather than pretending an installation token represents a human user.

The existing `getAuthenticatedIdentity()` method must be reviewed before it is used in production: a GitHub App installation identity is not the same thing as an authenticated human `/user` identity. Keep it unavailable or give it a correctly typed, separately authenticated meaning until the product actually requires that capability.

### 15.5 Required correction to the current implementation

The inspected branch currently has these concrete defects:

- `integrationLifecycle.connect()` accepts a caller-provided installation ID, calls `validateInstallationAccess()`, and writes the literal string `installation:<id>` into `SecretVault`.
- `GitHubAdapter.call()` invokes `resolveInstallationToken()`, but discards the token and sends the provider request without an `Authorization` header.
- `GitHubAdapter.resolveInstallation()` calls `GET /app/installations/{id}` through the same path that obtains an installation token. GitHub documents this endpoint as requiring an App JWT, not an installation token.
- The runtime configuration and server composition root contain no GitHub App ID/private-key configuration, App JWT signer, token issuer, or production secret-provider initialization.
- The optional live GitHub test only checks that `GITHUB_TEST_TOKEN` exists; it does not exercise an authenticated installation request.

Therefore, the current GitHub integration is not an authenticated GitHub App installation integration. Existing deterministic adapter tests prove normalization and error mapping only; they do not prove authenticated transport.

### 15.6 Implementation gate and acceptance tests

Do not wire the current placeholder into the vault or mark GitHub integration production-ready. Implement in this order after the platform secret/KMS and deployment identity decisions are accepted:

1. Define App-authentication, installation-token-issuance, and installation-transport contracts with no raw-token exposure to domain callers.
2. Implement App JWT creation with correct issuer, time bounds, signing key handling, and tests; keep the private key platform-scoped.
3. Implement installation ownership validation using App JWT.
4. Implement installation-token creation and strict response/expiry validation.
5. Implement authenticated transport and prove every installation resource request carries the correct Bearer token.
6. Replace caller-supplied installation-ID connection with a state-bound installation callback and tenant/integration binding.
7. Store installation metadata only; add bounded expiring token caching and invalidation.
8. Integrate the resulting credential-use path with the verified service identity and per-secret grant architecture from Sections 13–14 only when the platform secret boundary is available.
9. Add deterministic tests for wrong App, wrong installation, invalid state, replayed state, missing/expired token, token expiry refresh, auth header propagation, no token leakage, revocation, and cross-tenant installation binding.
10. Add an opt-in live contract test using a dedicated test GitHub App and installation. A personal PAT is not a substitute for an App installation token test.

Until these gates pass, GitHub connection must fail closed rather than persisting an installation-ID placeholder or pretending provider access succeeded.

### 15.7 External protocol references

The flow above follows GitHub's official documentation:

- [Authenticating as a GitHub App installation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) — App JWT, installation access-token generation, Bearer use, and token expiry.
- [GitHub REST API: Apps endpoints](https://docs.github.com/en/rest/apps/apps) — the installation lookup endpoint requires a JWT; installation-token creation is a separate App-authenticated endpoint.


### 15.8 Contract implementation status (2027-01-01)

A provider-neutral deployment choice is not required to implement the cryptographic and HTTP protocol contracts, provided private-key material is injected explicitly and no production composition root loads it. The work branch now contains:

- `githubAppAuth.ts`: an RS256 App JWT signer with bounded claims, an App-authenticated installation validator, an installation-token issuer with response/expiry validation, and a process-local expiry-aware token cache.
- `GitHubAdapter`: separate App-authenticated installation validation from installation-token-authenticated resource requests. Resource requests attach the Bearer token; a 401 invalidates the cached token and permits one retry. The token is not included in provider results or error messages.
- Deterministic tests for JWT claims/signature shape, invalid key configuration, App-authenticated installation lookup, installation identity mismatch, token issuance and expiry validation, cache invalidation, authenticated request headers, and bounded 401 retry.
- The runtime-foundation workflow runs the new deterministic GitHub App authentication test file. The optional live contract test now requires dedicated `GITHUB_APP_TEST_ID`, `GITHUB_APP_TEST_PRIVATE_KEY`, and `GITHUB_APP_TEST_INSTALLATION_ID` values; a personal access token is no longer treated as an App installation test.

This is a contract implementation, not production activation. No App ID/private key is read from environment variables, no GitHub App adapter is registered by the production composition root, no production token issuer is configured, and no KMS/private-key provider has been selected.

The previous integration connection path stored the literal `installation:<id>` placeholder and could transition an integration to connected without a real credential. That path now fails closed until the state-bound GitHub callback and secure credential lifecycle are implemented. Existing installation-ID-only connect calls must not be treated as successful connections.

The current branch's tests have not been executed in a repository runtime as part of these GitHub-hosted edits. The deterministic tests are wired into CI, but the current workflow only triggers on pushes to `main` or pull requests targeting `main`; this work branch has not been merged and no pull request has been opened. A passing CI result must be obtained before treating this implementation as verified.


### 15.9 GitHub installation callback state contract

The branch now includes a durable one-time callback-state boundary:

- `github_installation_states` stores only a SHA-256 hash of the opaque state, plus organization, integration, initiating actor, integration version, expiry, and consumption timestamp.
- State lifetime is ten minutes. State creation requires an authenticated tenant context and a pending GitHub integration at the expected optimistic-concurrency version.
- Callback completion validates the state shape and installation ID, atomically consumes the state before external GitHub I/O, reloads the integration within the bound organization, verifies that it remains pending at the original version, and validates the installation through the App-authenticated client.
- Concurrent callback attempts and replay cannot both consume one state. Provider failure after consumption requires a fresh connection attempt; state is not restored.
- Migration `024_github_installation_states.sql` and deterministic tests cover tenant/actor/integration/version binding, expiry, replay, concurrent consumption, provider failure, integration mutation, and malformed installation IDs.

This remains a domain/persistence contract, not a production callback endpoint. It does not construct a GitHub installation URL, register a production App client, persist a provider credential, or transition an integration to connected. Those operations remain blocked until the App slug/redirect configuration and secure credential provider are supplied through the approved composition root. The production server has not been wired to this service, so the existing fail-closed `/connect` path remains disabled.

The CI workflow now runs on pushes to the dedicated work branch as well as `main`, and migration verification expects 24 migrations. A passing run is still required before this change is considered build-verified.


### 15.10 Credential handoff and connection-finalization contract

The branch now defines an injected handoff contract in `githubInstallationFinalization.ts`:

- A stable SHA-256 idempotency key binds the organization, integration, expected integration version, and validated GitHub installation ID. It contains no credential material.
- The finalizer first reserves a stable credential reference through an injected persistence port. A connected replay returns the existing account/reference without issuing another installation token.
- The installation token is obtained only after a pending reservation exists, validated for non-empty value and future expiry, and written through an injected vault port. The raw token is never passed to the persistence port or returned to the caller.
- The persistence port's `commit` contract must atomically persist the external account and credential reference and transition the integration from pending to connected. It must return the original result for an idempotent connected replay.
- Vault I/O is deliberately outside the database transaction. If vault storage fails, database finalization is not attempted. If database finalization fails after vault storage, the reservation and reference are retained for retry; the service does not revoke the secret because a lost database response can make commit outcome ambiguous. A reconciler must later clean up abandoned reservations safely.
- The vault port must provide safe replacement semantics for the same reference on retry. Production must inject an approved KMS-backed implementation; no in-memory or environment-variable fallback is permitted.

Deterministic tests cover secret/reference separation, stable idempotency identity, connected replay, vault failure, expired token rejection, and retry after database failure. The PostgreSQL reservation/commit adapter and migration are now implemented as described in Section 15.11. Reconciliation and production composition-root wiring remain outstanding; the existing fail-closed `/connect` route remains disabled.


### 15.11 PostgreSQL reservation and atomic finalization implementation

Migration `025_github_connection_reservations.sql` and `PostgresGitHubConnectionFinalizationStore` implement the persistence port:

- Reservation creation is idempotent per organization and SHA-256 key. The stored binding is checked on every replay; a key cannot be reused for a different actor, integration, version, or installation.
- The reservation row is locked with `FOR UPDATE` during commit. The integration row is independently locked and must still be the same tenant's pending GitHub integration at the reserved version.
- External account upsert, stable integration-credential reference upsert, optimistic pending-to-connected transition, reservation completion, append-only audit row, immutable domain event, and transactional outbox row all commit in one PostgreSQL transaction.
- A connected replay returns the original account and credential reference. The database never receives the raw installation token; only the opaque vault reference and safe expiry/permission metadata are persisted.
- A stale integration version or any downstream constraint failure rolls back the account, credential-reference row, state transition, reservation completion, audit, and outbox together.
- The credential identity is stable per installation, and the migration enforces uniqueness of provider/credential-name rows to prevent duplicate references during safe retries.

Real-PostgreSQL integration tests cover reservation replay, connected replay, tenant-scoped reservation identities, persistence of audit/domain-event/outbox records, and rollback on stale optimistic version. These tests do not establish that the external vault write and database transaction are a distributed atomic transaction; the workflow remains a recoverable saga.

Still outstanding: a bounded reconciler for pending reservations and orphaned vault references, an approved production vault/KMS implementation with safe replacement and cleanup operations, production App configuration, and composition-root/callback-route wiring. Until those are complete, this adapter is not activated by the HTTP application and the existing fail-closed connect route remains the only exposed behavior.

### 15.12 Bounded reservation reconciliation inventory

The branch now includes a read-only reconciliation planner and PostgreSQL inventory query:

- The repository selects only pending reservations older than a caller-supplied cutoff, orders them oldest-first, and enforces a hard batch limit of 100.
- Each result is joined to its integration within the same organization. The planner classifies a candidate as **retryable** only when the integration is still a GitHub integration, remains pending, and has the exact reserved version.
- A missing integration or any kind/status/version mismatch is classified as **superseded**. Superseded candidates must not be retried automatically.
- The planner returns only tenant/integration/actor identifiers, installation ID, opaque credential reference, timestamps, and a reason. It does not retrieve secret values, mutate reservation state, revoke credentials, or delete vault entries.

This is intentionally an inventory and decision boundary, not a cleanup worker. Age alone cannot prove a vault reference is unused: a vault write may have succeeded before a database failure, or a database commit may have succeeded while its response was lost. Automatic deletion remains prohibited until the selected production vault exposes authenticated reference inspection and idempotent deletion, and a recovery policy can prove that the corresponding integration credential is not active. The next implementation gate is therefore a vault cleanup contract plus concurrency-safe reconciliation execution and real-PostgreSQL tests; no production cleanup job is enabled.


### 15.13 Concurrent finalization serialization

A dedicated real-PostgreSQL integration test now races two reservation attempts and two commits for the same organization-bound idempotency identity. It verifies that both reservation callers receive the same opaque credential reference, exactly one commit performs the transition, the competing commit returns the original connected result, and only one external account, credential row, audit record, domain event, and outbox record exist. This validates PostgreSQL row-lock serialization for concurrent retries; it does not authorize vault cleanup or production activation.


### 15.14 Bounded reconciliation leases

Migration 026 adds a short-lived, expiring claim lease and attempt counter to pending GitHub connection reservations. The PostgreSQL repository claims bounded batches using row locks with `SKIP LOCKED`, allowing multiple workers to coordinate without receiving the same live lease. Expired leases can be reclaimed, and a worker can release only its own still-pending claims. Candidate age is anchored to reservation creation time so updating lease metadata does not make an old reservation permanently ineligible. These leases are coordination only: they do not mark a reservation deleted, revoke a credential, or authorize vault cleanup. Production worker scheduling and vault-specific cleanup remain deferred pending an approved vault contract and hosting identity.


### 15.15 Reconciliation auditability and aggregate operations reporting

Migration `027_github_reconciliation_audit.sql` adds an append-only event ledger for the reconciliation lease lifecycle. Claim acquisition, expired-lease reclamation, and worker-owned release events are inserted in the same PostgreSQL transaction as the corresponding lease mutation. A failed audit insert therefore rolls back the lease change rather than creating an unobservable state transition.

The ledger records only the organization and reservation identifiers, event type, attempt count, lease expiry where applicable, and event timestamp. It does not store claim tokens, installation tokens, vault payloads, or credential references. No update/delete repository API is provided for these events.

The repository exposes an aggregate operational summary containing event counts for a caller-supplied time window and current pending/active/expired lease counts plus the oldest pending reservation timestamp. The summary deliberately omits tenant identifiers, installation identifiers, and vault references. This is a persistence-level reporting contract only; it is not an HTTP endpoint, dashboard, scheduled worker, or production alerting integration.

Real-PostgreSQL tests verify atomic audit records for claims, releases, and expired-lease recovery, as well as aggregate reporting. Vault inspection/deletion, credential cleanup, production scheduling, and KMS activation remain blocked by the platform and vault contract decisions described above.


### 15.16 Database-enforced reconciliation audit immutability

Migration `028_github_reconciliation_audit_immutability.sql` strengthens the append-only guarantee beyond repository convention. PostgreSQL triggers reject row updates and deletes and reject table truncation, including statements issued outside the repository. The migration explicitly grants SELECT and INSERT to the `udehlabs_app` runtime role, then revokes UPDATE, DELETE, and TRUNCATE. This makes the required operational-summary reads and transactional event inserts explicit rather than relying on assumed pre-existing grants.

Migration verification checks both trigger presence and runtime-role privileges. Real-PostgreSQL integration tests attempt UPDATE, DELETE, and TRUNCATE directly and require PostgreSQL to reject each operation. These controls protect against accidental or ordinary application-role mutation; privileged database owners/superusers remain capable of disabling triggers or changing privileges and must be governed through production database administration controls.

### 15.17 Concurrent vault-write fencing gap (2027-01-02)

A focused review of `GitHubInstallationFinalizer.finalize()` identified a race that is not covered by the PostgreSQL reservation/commit concurrency test:

1. Two finalizer processes can call `reserve()` for the same pending idempotency identity. PostgreSQL correctly returns the same stable credential reference to both callers.
2. Both callers can independently issue installation tokens.
3. Both callers can call `vault.put(reference, value, expiresAt)` before either database commit completes. The current vault port explicitly permits atomic replacement at the same reference on retry, but it has no generation, fencing token, compare-and-set precondition, or ownership token.
4. The database row lock ensures only one pending-to-connected transition. It does not prevent the other caller's external vault write from occurring after that transition or overwriting the token associated with the successful commit.

Consequently, the database may report the expiry and permissions from one token while the vault reference contains another token. Both tokens may be independently valid at write time, but the credential/reference metadata pair is not guaranteed to describe the same token. A connected replay is safe only after the reservation is observed as connected; concurrent callers that observed pending are not serialized across token issuance and vault I/O.

**A PostgreSQL-only lease is insufficient.** A worker may pause past lease expiry and resume with a delayed vault write. Preventing stale writers requires the vault's authoritative write operation to reject stale generations/fencing tokens (or provide an equivalent atomic conditional-write contract). A process-local mutex is also insufficient because finalizers may run in separate processes.

Required before this finalization path can be considered concurrency-safe:

- Replace unconditional same-reference replacement with a vault write contract that carries a monotonically ordered or otherwise non-reusable fencing generation and atomically rejects stale writes. The generation must be issued/validated by the authoritative reservation state and enforced by the vault, not merely checked by the caller.
- Define how a retry obtains a newer generation and how an already-connected reservation prevents further writes. The connected-state check and generation issuance must be race-safe.
- Ensure the committed database metadata (expiry and permissions) is taken from the exact vault generation that was accepted and cannot be superseded by an older or competing attempt.
- Add deterministic interleaving tests for two pending workers, delayed stale writes after lease expiry, commit-before-late-write, and vault/database failure boundaries; add integration tests for the chosen conditional-write/fencing semantics.
- Keep vault I/O outside PostgreSQL transactions. Do not use a long-lived database transaction as a substitute for external fencing.

Until these semantics are implemented and tested, treat the current finalizer as an injected contract/prototype rather than a safe multi-worker production credential handoff. Do not enable production wiring, add a plaintext fallback, or attempt orphan cleanup as a workaround. This finding does not invalidate the database's single-commit idempotency guarantee; it narrows what that guarantee proves.

### 15.18 Fenced credential writes and reservation generations (2027-01-02)

The branch now implements the database and domain portions of the fencing contract identified in Section 15.17:

- Migration `029_github_credential_write_fencing.sql` adds a non-negative, monotonically advanced `credential_write_generation` to each reservation.
- Every reservation call that observes a pending row advances the generation while holding that row's PostgreSQL lock. A connected replay returns the existing generation and does not advance it.
- The finalizer passes the generation to the injected vault port. The port contract requires the vault to atomically reject an older generation and to reject a conflicting payload that reuses the same generation. Repeating the exact same generation and payload must be idempotent.
- The PostgreSQL commit adapter accepts a pending finalization only when its generation equals the reservation's current generation. A delayed worker therefore cannot commit metadata for a generation superseded by a later reservation attempt.
- Deterministic unit coverage forces a delayed generation-1 vault write to resume after generation 2 has been accepted and verifies that the stale write is rejected. PostgreSQL integration coverage verifies generation advancement and rejection of a stale commit.
- Migration verification now requires migration 029 and checks the generation column's type.

This closes the application/database coordination gap only when the injected vault enforces the specified atomic generation check. No production vault adapter currently exists, and a fake/unit-test vault cannot prove that an external KMS or secret manager implements compare-and-set semantics correctly. Production activation remains blocked until a selected vault's authoritative conditional-write behavior is implemented and contract-tested, including same-generation idempotency, stale-generation rejection, durability across process restarts, and the exact accepted-generation/metadata relationship. The deployment platform, workload identity, KMS/private-key provisioning, and production composition root remain unresolved. No production credentials have been activated.

### 15.19 Reusable vault-adapter conformance suite (2027-01-02)

A reusable contract runner now exists at `services/api/src/tests/githubInstallationCredentialVault.conformance.ts`. A concrete adapter test registers the runner with a factory that creates an isolated test namespace, exposes a test-only inspection probe, and can reopen a fresh adapter instance over the same backing store.

The suite verifies:
- a generation and exact payload are stored;
- repeating the exact same generation, value, and expiry is idempotent;
- a different payload or expiry at the same generation is rejected without changing stored state;
- an older generation is rejected without changing the newer value;
- non-positive, fractional, NaN, and unsafe generations are rejected;
- a fresh adapter instance observes the same generation and payload, and still rejects an older generation after reopening.

The current registration uses a deterministic in-memory reference adapter solely to exercise the reusable test runner. It does **not** demonstrate durable persistence or prove a production provider's atomicity. Future provider adapters must register the same suite against an isolated provider test account and durable backing store. Their test-only inspection mechanism must not become a production plaintext-read API. The adapter's conditional generation check must be enforced atomically by the provider, not by a process-local mutex or a read-then-write sequence. Production approval additionally requires provider-specific evidence for atomic compare-and-set behavior, durability across independent adapter instances/processes, and safe handling of provider timeouts with unknown write outcomes.


### 15.20 Ambiguous vault-write outcomes and retry recovery (2027-01-02)

The vault port now distinguishes a definite provider rejection from an unknown write outcome through the provider-neutral `GitHubVaultWriteError` contract:

- `rejected` is reserved for cases where the adapter can establish that the provider did not apply the write.
- `unknown` covers timeouts, connection loss, and lost responses where the provider may already have committed the write.
- Neither outcome permits the finalizer to continue to the PostgreSQL commit. The finalizer does not interpret an exception as proof that the secret is absent and does not attempt compensating deletion.
- A subsequent finalization retry obtains a newer reservation generation and a fresh installation token. The vault must atomically fence delayed writes from earlier generations. If the original write had succeeded despite its lost response, the newer generation safely replaces it; if the old write is still in flight, it must be rejected when it arrives after the newer generation.
- A database commit error remains similarly ambiguous: the caller must not delete the vault entry. A retry first re-reads reservation state; a committed reservation returns the existing connection, while a still-pending reservation advances its generation before another vault write.

A deterministic unit test simulates a provider that persists generation 1 and then returns an unknown outcome. It verifies that no database commit occurs, that retry uses generation 2 and a fresh token, and that only generation 2 is subsequently committed. This tests the caller's recovery contract; it does not prove any real provider's atomic fencing or durability.

Provider adapters must preserve the distinction where their APIs allow it and must never label an uncertain result as a definite rejection. If a provider cannot reliably classify the outcome, it must report `unknown`. No automatic in-process retry is performed because retrying with the same token/generation after an uncertain response is not required for recovery and may obscure the authoritative reservation generation. Production activation remains blocked pending provider selection, provider-backed conformance tests across independent processes, and approved hosting/KMS identity and key provisioning.


### 15.21 Reconciliation inventory and credential-state uncertainty (2027-01-02)

Reconciliation output now makes two safety facts explicit for every pending reservation:

- `credentialState` is always `unknown`. A pending database row cannot establish whether a vault write was rejected, persisted before a lost response, or remains in flight.
- `automaticCleanupAllowed` is always `false`. Neither a retryable nor a superseded classification authorizes deletion or revocation. Superseded rows require provider-backed review; retryable rows may be finalized again only through the normal reservation path, which advances the fencing generation and issues a fresh token.

The stale inventory query now uses reservation `created_at`, matching the lease-claim query. Previously, `listStalePending` filtered and ordered by `updated_at`, while `claimStalePending` used `created_at`. Since claiming a row updates `updated_at`, a claimed-but-still-pending reservation could disappear from the inventory despite remaining stale. The corrected query keeps age anchored to creation time; the returned `reservationUpdatedAt` remains available as operational metadata.

Unit tests assert that every classification preserves unknown credential state and prohibits automatic cleanup. A real-PostgreSQL integration regression test claims old reservations and then verifies that they remain visible in the stale inventory after their `updated_at` timestamps have changed. These controls do not implement a cleanup worker and do not establish provider-side credential state.

### 15.22 Fenced reconciliation lease renewal (2027-01-02)

Reconciliation workers can extend a lease only while all of the following remain true in the same conditional database update: the reservation is still pending, the supplied claim token is still the current owner token, and the existing lease has not expired. A worker whose lease has expired cannot revive it, even if no replacement worker has claimed the reservation yet. It must use the ordinary claim path, which creates a new claim token and records a new acquisition/reclaim event.

Lease durations are bounded to 1–15 minutes, matching the initial claim contract. A successful renewal and its append-only `lease_renewed` audit event commit in one transaction. A stale token, expired lease, or reservation no longer pending produces a zero-row result and no audit event. The renewal migration extends the audit event constraint without weakening the existing append-only triggers or application-role grants.

Real-PostgreSQL integration coverage verifies that the active owner can renew, an unrelated token cannot renew, and an expired owner cannot revive its lease before another claim reclaims it. This remains coordination-only: renewal does not authorize a retry, vault inspection, deletion, revocation, or any change to credential state.

### 15.23 Execution-time reconciliation revalidation (2027-01-02)

The reconciliation repository now exposes a read-only revalidation operation for a claimed reservation. It requires the current claim token and integration ID, then checks that the reservation is still pending, the claim token still matches, and the lease remains unexpired. Within one short database transaction it locks the reservation and reads/locks the current integration row, returning a fresh snapshot rather than relying on the integration state captured when the worker first claimed the item.

If ownership has been lost, the lease has expired, or the reservation is no longer pending, revalidation returns no candidate. If the integration row is missing, the returned snapshot records null integration state and classification becomes superseded. A changed status or version is therefore visible to the caller before it decides whether to attempt normal finalization.

This revalidation is deliberately not a retry authorization or a lock held across provider I/O. State can change after the read transaction ends. Any actual retry must still go through the ordinary finalization path, which obtains a new reservation fencing generation, requests a fresh installation token, and validates the integration again at database commit. Revalidation performs no vault read, write, inspect, deletion, or revocation. PostgreSQL integration coverage changes the integration after the initial claim and verifies that revalidation returns the updated state and classifies it as superseded; a token that does not own the lease returns no candidate.

### 15.24 Expired-lease revalidation denial (2027-01-02)

The execution-time revalidation integration test now verifies the lease-expiry boundary explicitly. After a worker successfully revalidates its live claim, the test expires that lease directly in PostgreSQL and confirms that the same claim token immediately receives no candidate from a subsequent revalidation call, even before another worker reclaims the reservation.

This is distinct from merely testing an unrelated token: a token that was valid moments earlier must cease to establish ownership when its lease expires. Revalidation therefore requires both current token equality and a lease expiry later than the database's current time on every call. The test does not infer that an expired reservation is safe to retry; the ordinary claim path must issue a new token, and normal finalization must still issue a newer credential-write generation. No vault operation or credential cleanup is performed.

### 15.25 Lease-renewal operational visibility (2027-01-02)

The aggregate reconciliation operational summary now includes the count of successful `lease_renewed` audit events within the requested reporting window. This completes the summary's coverage of the implemented lease lifecycle events: claim acquisition, expired-lease reclamation, claim release, and lease renewal.

The value is aggregate-only and follows the existing time-window semantics. It exposes no tenant, reservation, claim-token, installation, or credential-reference data. The integration test asserts that a successful renewal appears in the summary. This is reporting only; it does not add scheduling, alerting, or authority to retry or alter credentials.


### 15.26 Provider-neutral service identity and consumer-grant policy contracts (2027-01-02)

The domain now defines separate service identity and secret consumer-grant contracts in `services/api/src/domain/serviceIdentity.ts`. The service identity model is distinct from the human/agent `AuthPrincipal` model and carries a stable registered identity, organization binding, workload name, active/revoked status, bounded authentication lifetime, and normalized proof metadata. The verifier interface accepts adapter-specific proof plus audience and correlation ID and returns a branded verified identity. Raw proof material is not part of the normalized identity.

A pure fail-closed policy predicate checks the exact organization, secret, service identity, purpose, operation, grant status, validity window, and grant version. Deterministic tests cover the positive case and denial for revoked/expired identities, missing/revoked/not-yet-valid/expired grants, cross-organization/secret/service/purpose mismatches, missing operation, invalid version, and malformed time or identity input.

This is deliberately a contract and policy slice only. The brand is compile-time plumbing, not cryptographic proof. No proof verifier, service registry, grant repository, grant-management API, secret persistence, audit workflow, or plaintext-release path has been implemented. The predicate does not establish that a service identity was actually authenticated and must only be called after a production verifier and authoritative tenant-scoped repositories are wired. No production service identity or `secret.use` permission is enabled. The deployment-specific verifier and provisioning process remain unresolved.


### 15.27 Tenant-bound service identity and secret-grant persistence schema (2027-01-02)

Migration `031_service_identity_and_secret_consumer_grants.sql` adds three metadata-only tables:

- `service_identities` stores organization-bound registered workload identities, normalized proof-binding metadata, active/revoked status, and a version. The uniqueness constraint prevents duplicate proof bindings within an organization.
- `managed_secrets` stores an organization-bound opaque vault reference and active/revoked/expired metadata. It stores no plaintext, ciphertext, wrapped data-encryption key, or provider credential.
- `secret_consumer_grants` binds one organization, one managed secret, one registered service identity, one exact purpose, the supported operation set, status, validity window, and optimistic version.

Composite foreign keys require both the referenced secret and service identity to belong to the grant's organization. Database constraints reject invalid validity windows and operations other than the currently supported `use` operation. A unique scope constraint prevents duplicate grant rows for the same organization/secret/service/purpose tuple.

The `udehlabs_app` runtime role receives SELECT only on these three tables. It cannot directly insert, update, delete, or truncate identity, secret, or grant metadata. This is intentional: no service-registration or grant-management control plane has yet been approved. Provisioning and revocation therefore remain unavailable through the runtime application until an audited administrative boundary is designed. The migration verifier checks the new schema, composite tenant constraints, and least-privilege grants. A real-PostgreSQL integration test checks valid insertion, cross-tenant reference rejection, unsupported operations, invalid time windows, and runtime privileges.

This schema does not authenticate service proofs, establish a production identity, authorize plaintext release, or implement a KMS/vault adapter. It provides database-enforced tenant consistency for the later verifier and grant repositories without making caller-supplied identity data trusted. Production `secret.use` remains disabled.

### 15.28 Tenant-scoped authorization snapshot repository (2027-01-02)

A read-only PostgreSQL repository now loads the current service identity, managed-secret lifecycle state, and exact consumer grant in one tenant-scoped query. Its organization boundary is taken from the verifier-produced identity, not from request data. The query requires an active managed secret and an exact secret/service/purpose relationship; missing or cross-tenant records return no authorization snapshot. The returned normalized identity and grant are intended for the existing pure fail-closed policy predicate, which still checks service and grant status, expiry, operation, and version.

The repository performs no writes and returns no secret material. Integration coverage verifies a valid scoped snapshot, denial for a mismatched organization, denial after grant revocation, and no snapshot after secret revocation. The snapshot also retains the managed-secret status and version alongside the service and grant versions, allowing a later use-time protocol to detect metadata changes without treating the snapshot as a lease or durable authorization. Integration coverage additionally verifies that service-identity revocation is rejected by the policy predicate and that secret metadata is scoped to the expected organization. It must only be called after a trusted service-proof verifier has authenticated the workload; the TypeScript brand is not proof. This snapshot is not a durable authorization token and must not be treated as permission to release plaintext later. Any future secret-use implementation must revalidate current state as close as possible to use and coordinate version/status checks with the vault operation without holding a database transaction across provider I/O.

No service-proof verifier, provisioning or revocation control plane, KMS adapter, plaintext retrieval, or production credential activation is introduced by this step. Runtime application permissions remain SELECT-only, and production secret-use remains disabled.


### 15.29 Provider-neutral control-plane authorization policy (2027-01-02)

A provider-neutral policy now defines who may administer service identities and secret-consumer grants. Registration, revocation, grant creation, and grant revocation are restricted to an authenticated human principal with stepped-up assurance and an active owner or admin membership in the exact target organization. Agent and system principals, missing or anonymous actors, ordinary password-only sessions, non-admin roles, suspended/removed memberships, cross-organization membership, and malformed request context are denied. Deterministic tests cover each action and these denial boundaries.

This policy is not an administrative endpoint, a persistence adapter, or a grant to the runtime database role. It does not provision identities, mutate grants, create audit events, or grant secret-use authority. The database runtime role remains SELECT-only on service identity, managed-secret, and consumer-grant metadata. A future control plane must use a separately provisioned privileged database identity or narrowly scoped audited procedure, enforce optimistic version preconditions, append immutable audit events in the same transaction as each mutation, and bind every mutation to the authenticated actor and organization. That privileged identity, hosting boundary, and credential provisioning mechanism remain unresolved; no credentials or plaintext fallback are introduced here.


### 15.30 Audited control-plane command contracts (2027-01-02)

The branch now defines provider-neutral command contracts for service-identity registration and revocation, and secret-consumer-grant creation and revocation. Each command carries a server-derived organization and actor audit context, a correlation ID, an idempotency key, and an optimistic version precondition. Creation requires the initial version precondition; revocation requires a positive current version. Grant creation is limited to the currently supported `use` operation and requires a valid, increasing validity interval. The command surface accepts metadata and proof-binding identifiers only; it has no field for secret values or raw proof material.

The `AuditedServiceIdentityControlPlanePort` contract requires each adapter to enforce tenant scope and the expected version, bind idempotency to the canonical command digest, and append the immutable audit event in the same transaction as the mutation and idempotency record. An audit failure must roll back the mutation. Results distinguish applied, version conflict, idempotency conflict, and missing resource. The port is a contract only: no PostgreSQL write adapter, endpoint, or runtime invocation is enabled. The `udehlabs_app` role remains SELECT-only on service identity, managed-secret, and consumer-grant tables. A future implementation must not route these commands through that role or claim atomic audit semantics until a separately provisioned and reviewed privileged boundary exists.

Deterministic tests cover audit-context derivation from active owner membership, denial for non-human/non-admin/cross-tenant actors, create and revoke version preconditions, supported grant operation and validity window, idempotency-key requirements, and tenant consistency. Authorization policy validation was also hardened to reject malformed correlation IDs, membership collections, role fields, and action values without throwing.


The shared command execution gate now applies the stepped-up owner/admin policy before calling the injected persistence port. It rejects malformed commands and audit-context substitution (actor, organization, principal type, or correlation ID) without invoking the port. Tests verify denied actors and substituted audit identities produce zero adapter calls, while a valid authorized command is passed exactly once. This gate does not implement or simulate database atomicity; those guarantees remain obligations of a future separately privileged adapter.



### 15.31 Execution-time expiry enforcement for control-plane commands (2027-01-02)

The shared command execution gate now rejects a service-identity registration whose expiry is at or before the authoritative execution time, and rejects a consumer-grant creation whose expiry is at or before that time. This closes the gap between structural timestamp validity and temporal usability: a syntactically valid but already-expired command must not reach a future privileged adapter. Scheduled grants with a future `notBefore` remain valid when their expiry is still in the future. Deterministic tests verify both expired identity and expired grant commands return an invalid-command result and invoke the persistence port zero times.

The execution-time check is an application-layer guard, not a substitute for database constraints or adapter-side validation. A privileged adapter must independently enforce time and version preconditions using a trusted clock at the mutation boundary. No persistence adapter, endpoint, production credential, or write privilege is added.


### 15.32 Canonical idempotency input and replay contract (2027-01-02)

The control-plane domain now exposes a deterministic canonical JSON representation for each structurally valid administrative command. Its ordered representation binds organization, authenticated audit actor, principal type, action, expected version, and every action-specific mutation field, including normalized ISO timestamps and the supported grant operation list. The idempotency key is used as the lookup key and is not included in its own digest. Correlation ID is excluded so a retry with a new request correlation can still represent the same semantic command; the original committed audit event remains authoritative and a replay must not append a second mutation-success event.

The port result contract distinguishes a newly applied command from an idempotent replay. A future adapter must hash the exact UTF-8 canonical representation, scope records by organization/action/idempotency key, reject reuse of a key with a different digest, and return the original applied resource/version for an identical retry. It must bind the record to the authenticated actor and preserve the original audit event rather than silently attributing a replay as a second mutation. Canonicalization and replay semantics have deterministic unit coverage; no digest storage, database adapter, write privilege, endpoint, or production activation is implemented in this step.


### 15.33 Deterministic command digest primitive (2027-01-02)

The domain now derives a lowercase hexadecimal SHA-256 fingerprint from the exact UTF-8 bytes of the canonical command representation. Invalid commands return no digest. A fixed test vector verifies the byte representation and digest, while additional tests verify correlation-independent retry stability, mutation sensitivity, and invalid-command rejection.

This is a deterministic domain primitive only. It does not store or reserve idempotency keys, provide replay concurrency control, persist results, or establish database atomicity. A future adapter must still scope and compare the digest within its organization/action/idempotency-key transaction and preserve the original audit event on replay. No persistence adapter, endpoint, write privilege, production credential, or activation is introduced.


### 15.34 Complete command-action digest coverage (2027-01-02)

Deterministic tests now exercise canonicalization and SHA-256 fingerprinting for all four administrative command variants: service-identity registration, service-identity revocation, consumer-grant creation, and consumer-grant revocation. The tests verify distinct action representations, valid 64-character lowercase hexadecimal digests, and stable retry fingerprints when only the idempotency lookup key or correlation ID changes. They also verify representative action-specific mutation fields change the digest, including identity and grant identifiers, grant purpose, and grant validity start time.

This coverage validates the domain representation only. It does not implement key reservation, concurrent replay arbitration, result persistence, privileged mutation, or same-transaction audit. Those remain mandatory adapter responsibilities and are not enabled by this change.


### 15.35 Pure idempotency replay classification (2027-01-02)

The domain exposes a pure classifier for a command digest and an already-retrieved stored digest. It distinguishes a new command (no stored record), an identical replay, reuse of the same scoped key with a different digest, an invalid incoming command, and a malformed stored digest. The classifier does not perform lookup, reserve keys, lock rows, persist results, or decide transaction boundaries.

Adapters must fail closed on malformed stored digests and must scope records by organization, action, and idempotency key. Concurrent requests must be serialized by the adapter's transactional persistence mechanism; the idempotency record, mutation, and immutable audit event must commit atomically. An identical replay returns the original resource/version and must not create a second mutation-success audit event. This helper introduces no database adapter, write privilege, endpoint, production credential, or activation.
