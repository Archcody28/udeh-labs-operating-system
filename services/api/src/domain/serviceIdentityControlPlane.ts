/**
 * Provider-neutral authorization boundary for service-identity and consumer-grant administration.
 *
 * This policy deliberately does not persist records or provision credentials.
 * Production commands must be routed through a separately provisioned privileged
 * control-plane adapter; the runtime database role remains read-only here.
 */
import type { AuthPrincipal } from "./principal.js";
import { membershipIn } from "./principal.js";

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
  if (!actor || actor.kind !== "human" || !actor.subjectId?.trim()) return false;
  if (actor.assurance !== "stepped-up") return false;
  if (!organizationId?.trim() || !(now instanceof Date) || !Number.isFinite(now.getTime())) return false;
  if (![
    "service-identity.register",
    "service-identity.revoke",
    "secret-consumer-grant.create",
    "secret-consumer-grant.revoke",
  ].includes(action)) return false;
  if (actor.correlationId?.trim() === "") return false;

  const membership = membershipIn(actor, organizationId);
  if (!membership) return false;
  const role = membership.role.trim().toLowerCase();
  return role === "owner" || role === "admin";
}
