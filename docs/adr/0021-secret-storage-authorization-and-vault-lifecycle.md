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
