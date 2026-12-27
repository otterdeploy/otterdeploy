/**
 * Org-scoped queries for the other parts of a status page: custom domains
 * (install-wide unique hostnames) and subscribers (personal data, gated by
 * `statusPage:subscribers` in the router). Components: ./queries-components.
 */
import type {
  StatusPageDomainId,
  StatusPageId,
  StatusPageSubscriberId,
} from "@otterdeploy/shared/id";
import type { z } from "zod";

import { db } from "@otterdeploy/db";
import {
  type StatusPageDomainRow,
  type StatusPageSubscriberRow,
  statusPageDomain,
  statusPageSubscriber,
} from "@otterdeploy/db/schema";
import { and, asc, eq } from "drizzle-orm";

import type { statusPageDomainSchema, statusPageSubscriberSchema } from "./contract";

import {
  type CreateOutcome,
  insertRow,
  pageExists,
  type Scope,
  toIso,
  toIsoOrNull,
  owned,
} from "./queries-shared";

export type DomainView = z.infer<typeof statusPageDomainSchema>;
export type SubscriberView = z.infer<typeof statusPageSubscriberSchema>;

function toDomainView(row: StatusPageDomainRow): DomainView {
  return {
    id: row.id,
    statusPageId: row.statusPageId,
    hostname: row.hostname,
    verifiedAt: toIsoOrNull(row.verifiedAt),
    createdAt: toIso(row.createdAt),
  };
}

function toSubscriberView(row: StatusPageSubscriberRow): SubscriberView {
  return {
    id: row.id,
    statusPageId: row.statusPageId,
    email: row.email,
    confirmedAt: toIsoOrNull(row.confirmedAt),
    unsubscribedAt: toIsoOrNull(row.unsubscribedAt),
    createdAt: toIso(row.createdAt),
  };
}

// ─── Domains ──────────────────────────────────────────────────────────────

export async function listDomains(scope: Scope, statusPageId: StatusPageId): Promise<DomainView[]> {
  const rows = await db
    .select()
    .from(statusPageDomain)
    .where(
      and(
        eq(statusPageDomain.statusPageId, statusPageId),
        eq(statusPageDomain.organizationId, scope.organizationId),
      ),
    )
    .orderBy(asc(statusPageDomain.createdAt), asc(statusPageDomain.id));
  return rows.map(toDomainView);
}

export async function addDomain(
  scope: Scope,
  input: { statusPageId: StatusPageId; hostname: string },
): Promise<CreateOutcome<DomainView>> {
  if (!(await pageExists(scope, input.statusPageId))) return { kind: "missing" };
  const inserted = await insertRow(
    () =>
      db
        .insert(statusPageDomain)
        .values({ organizationId: scope.organizationId, ...input })
        .returning(),
    "status_page_domain",
  );
  return inserted.kind === "created"
    ? { kind: "created", row: toDomainView(inserted.row) }
    : inserted;
}

export async function removeDomain(scope: Scope, id: StatusPageDomainId): Promise<boolean> {
  const rows = await db
    .delete(statusPageDomain)
    .where(owned(statusPageDomain, scope, id))
    .returning({ id: statusPageDomain.id });
  return rows.length > 0;
}

// ─── Subscribers ──────────────────────────────────────────────────────────

export async function listSubscribers(
  scope: Scope,
  statusPageId: StatusPageId,
): Promise<SubscriberView[] | null> {
  if (!(await pageExists(scope, statusPageId))) return null;
  const rows = await db
    .select()
    .from(statusPageSubscriber)
    .where(
      and(
        eq(statusPageSubscriber.statusPageId, statusPageId),
        eq(statusPageSubscriber.organizationId, scope.organizationId),
      ),
    )
    .orderBy(asc(statusPageSubscriber.createdAt), asc(statusPageSubscriber.id));
  return rows.map(toSubscriberView);
}

export async function addSubscriber(
  scope: Scope,
  input: { statusPageId: StatusPageId; email: string },
): Promise<CreateOutcome<SubscriberView>> {
  if (!(await pageExists(scope, input.statusPageId))) return { kind: "missing" };
  const inserted = await insertRow(
    () =>
      db
        .insert(statusPageSubscriber)
        .values({ organizationId: scope.organizationId, ...input })
        .returning(),
    "status_page_subscriber",
  );
  return inserted.kind === "created"
    ? { kind: "created", row: toSubscriberView(inserted.row) }
    : inserted;
}

export async function removeSubscriber(scope: Scope, id: StatusPageSubscriberId): Promise<boolean> {
  const rows = await db
    .delete(statusPageSubscriber)
    .where(owned(statusPageSubscriber, scope, id))
    .returning({ id: statusPageSubscriber.id });
  return rows.length > 0;
}
