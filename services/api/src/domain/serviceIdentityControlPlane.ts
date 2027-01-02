/**
 * Provider-neutral authorization boundary for service-identity and consumer-grant administration.
 *
 * This policy deliberately does not persist records or provision credentials.
 * Production commands must be routed through a separately provisioned privileged
 * control-plane adapter; the runtime database role remains read-only here.
 */
import type { AuthPrincipal } from "./principal.js";


export type ServiceIdentityControlAction =
  | "service-identity.register"
  | "service-identity.revoke"
  | "secret-consumer-grant.create"
  | "secret-consumer-grant.revoke";

export interface ServiceIdentityControlRequest {
  actor: AuthPrincipal | null;
  organizationId: string;
  action: ServiceIdentityControlAction;
  now: Date;
}

/**
 * Only an authenticated human owner/admin with stepped-up assurance and an
 * active membership in the exact organization may administer workload access.
 * Agents, system principals, missing actors and malformed context are denied.
 */
export function canAdministerServiceIdentity(input: ServiceIdentityControlRequest): boolean {
  const { actor, organizationId, action, now } = input;
  if (!actor || actor.kind !== "human" || typeof actor.subjectId !== "string" || !actor.subjectId.trim()) return false;
  if (actor.assurance !== "stepped-up") return false;
  if (typeof organizationId !== "string" || !organizationId.trim() || !(now instanceof Date) || !Number.isFinite(now.getTime())) return false;
  if (typeof action !== "string" || ![
    "service-identity.register",
    "service-identity.revoke",
    "secret-consumer-grant.create",
    "secret-consumer-grant.revoke",
  ].includes(action)) return false;
  if (typeof actor.correlationId !== "string" || !actor.correlationId.trim()) return false;
  if (!Array.isArray(actor.memberships)) return false;

  const membership = actor.memberships.find((item) =>
    item && item.organizationId === organizationId && item.status === "active"
  );
  if (!membership || typeof membership.role !== "string") return false;
  const role = membership.role.trim().toLowerCase();
  return role === "owner" || role === "admin";
}
