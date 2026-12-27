/**
 * The four permission tiers of the monitoring router, built once, and the
 * small steps every handler repeats: scope, audit target, and turning a
 * versioned write's outcome into either the row or the typed refusal.
 * See ./index.ts for what each tier means.
 */
import type { OrganizationId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import type { Scope, WriteOutcome } from "./queries-shared";

import { requirePermission } from "../..";
import { publishOrgEvent } from "../project/project-event-bus";

export const read = requirePermission({ monitoring: ["read"] }).monitoring;
export const write = requirePermission({ monitoring: ["update"] }).monitoring;
export const publish = requirePermission({ statusPage: ["publish"] }).monitoring;
export const subscribers = requirePermission({ statusPage: ["subscribers"] }).monitoring;

interface Handling {
  log: RequestLogger;
  activeOrganizationId: OrganizationId;
}

/** The query modules' scope: always the caller's active organization. */
export function scopeOf(context: Handling): Scope {
  return { organizationId: context.activeOrganizationId };
}

/** Name the record a request touches in the wide event. Never an address or a name. */
export function target(context: Handling, type: string, id: string): void {
  context.log.set({ target: { type, id } });
}

/** Tell every other session of the organization to refetch its monitoring collections. */
function changed(organizationId: OrganizationId): void {
  publishOrgEvent(organizationId, "monitoring");
}

/** A freshly written row: audit it, resync, hand it back. */
export function recorded<T extends { id: string }>(context: Handling, type: string, row: T): T {
  target(context, type, row.id);
  changed(context.activeOrganizationId);
  return row;
}

interface RecordErrors {
  NOT_FOUND(): Error;
  CONFLICT(): Error;
}

/**
 * Settle a versioned write: a missing record is NOT_FOUND, a stale version is
 * CONFLICT (and nothing else is), anything else resyncs and returns the row.
 */
export function settle<T>(outcome: WriteOutcome<T>, errors: RecordErrors, context: Handling): T {
  if (outcome.kind === "missing") throw errors.NOT_FOUND();
  if (outcome.kind === "conflict") throw errors.CONFLICT();
  changed(context.activeOrganizationId);
  return outcome.row;
}

/** Settle an unversioned delete (domains, subscribers): gone is NOT_FOUND. */
export function removed<T>(
  deleted: boolean,
  id: T,
  errors: Pick<RecordErrors, "NOT_FOUND">,
  context: Handling,
): { id: T } {
  if (!deleted) throw errors.NOT_FOUND();
  changed(context.activeOrganizationId);
  return { id };
}
