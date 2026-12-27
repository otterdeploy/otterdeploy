/**
 * Org-scoped queries for status pages: the page record, its list row, and the
 * publish switch. Components, domains and subscribers live in
 * ./queries-page-parts.ts.
 */
import type { StatusPageId } from "@otterdeploy/shared/id";
import type { StatusPageVisibility } from "@otterdeploy/shared/monitoring";
import type { z } from "zod";

import { db } from "@otterdeploy/db";
import {
  type StatusPageRow,
  statusPage,
  statusPageComponent,
  statusPageDomain,
} from "@otterdeploy/db/schema";
import { omitUndefined } from "@otterdeploy/shared/object";
import { Result } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";

import type {
  statusPageDetailSchema,
  statusPageListItemSchema,
  statusPageSchema,
} from "./contract";

import { listComponents } from "./queries-components";
import { listDomains } from "./queries-page-parts";
import {
  bump,
  duplicateOrThrow,
  insertRow,
  nowSql,
  type Scope,
  toIso,
  toIsoOrNull,
  type WriteOutcome,
  owned,
  ownedAt,
} from "./queries-shared";

export type StatusPageView = z.infer<typeof statusPageSchema>;
export type StatusPageListItem = z.infer<typeof statusPageListItemSchema>;
export type StatusPageDetail = z.infer<typeof statusPageDetailSchema>;

function toStatusPageView(row: StatusPageRow): StatusPageView {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    accent: row.accent,
    visibility: row.visibility,
    publishedAt: toIsoOrNull(row.publishedAt),
    version: row.version,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

const componentCount = db
  .select({ n: sql<number>`count(*)`.mapWith(Number) })
  .from(statusPageComponent)
  .where(eq(statusPageComponent.statusPageId, statusPage.id));

const domainCount = db
  .select({ n: sql<number>`count(*)`.mapWith(Number) })
  .from(statusPageDomain)
  .where(eq(statusPageDomain.statusPageId, statusPage.id));

export async function listStatusPages(scope: Scope): Promise<StatusPageListItem[]> {
  const rows = await db
    .select({
      page: statusPage,
      componentCount: sql<number>`(${componentCount})`.mapWith(Number),
      domainCount: sql<number>`(${domainCount})`.mapWith(Number),
    })
    .from(statusPage)
    .where(eq(statusPage.organizationId, scope.organizationId))
    .orderBy(asc(statusPage.createdAt), asc(statusPage.id));
  return rows.map((r) => ({
    ...toStatusPageView(r.page),
    componentCount: r.componentCount,
    domainCount: r.domainCount,
  }));
}

async function getStatusPageRow(scope: Scope, id: StatusPageId): Promise<StatusPageRow | null> {
  const [row] = await db
    .select()
    .from(statusPage)
    .where(owned(statusPage, scope, id));
  return row ?? null;
}

export async function getStatusPageDetail(
  scope: Scope,
  id: StatusPageId,
): Promise<StatusPageDetail | null> {
  const row = await getStatusPageRow(scope, id);
  if (!row) return null;
  const [components, domains] = await Promise.all([
    listComponents(scope, id),
    listDomains(scope, id),
  ]);
  return { ...toStatusPageView(row), components, domains };
}

export interface StatusPageInput {
  name: string;
  slug: string;
  description: string;
  accent: string;
  visibility: StatusPageVisibility;
}

export async function createStatusPage(
  scope: Scope,
  input: StatusPageInput,
): Promise<{ kind: "created"; row: StatusPageView } | { kind: "duplicate" }> {
  const inserted = await insertRow(
    () =>
      db
        .insert(statusPage)
        .values({ organizationId: scope.organizationId, ...input })
        .returning(),
    "status_page",
  );
  return inserted.kind === "created"
    ? { kind: "created", row: toStatusPageView(inserted.row) }
    : inserted;
}

/**
 * A slug change on a published page re-addresses it: the old URL stops
 * serving. Deliberate; the operator chose the slug and the row says so.
 */
export async function updateStatusPage(
  scope: Scope,
  id: StatusPageId,
  version: number,
  patch: Partial<StatusPageInput>,
): Promise<WriteOutcome<StatusPageView> | { kind: "duplicate" }> {
  const written = await Result.tryPromise({
    try: () =>
      db
        .update(statusPage)
        .set({
          ...omitUndefined(patch),
          // A page that stops being public stops being published. The publish
          // switch is only ever meaningful on a public page.
          ...(patch.visibility === "private" ? { publishedAt: null } : {}),
          version: bump(statusPage.version),
          updatedAt: nowSql,
        })
        .where(ownedAt(statusPage, scope, id, version))
        .returning(),
    catch: (error) => error,
  });
  if (written.isErr()) return duplicateOrThrow(written.error);
  const [row] = written.value;
  if (row) return { kind: "updated", row: toStatusPageView(row) };
  return (await getStatusPageRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
}

export async function deleteStatusPage(
  scope: Scope,
  id: StatusPageId,
  version: number,
): Promise<WriteOutcome<StatusPageId>> {
  const [row] = await db
    .delete(statusPage)
    .where(ownedAt(statusPage, scope, id, version))
    .returning({ id: statusPage.id });
  if (row) return { kind: "updated", row: row.id };
  return (await getStatusPageRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
}

/**
 * Put the page on the internet. Requires `visibility = public`, checked in the
 * same statement so a concurrent visibility change cannot slip a private page
 * out between a read and a write.
 */
export async function publishPage(
  scope: Scope,
  id: StatusPageId,
  version: number,
): Promise<WriteOutcome<StatusPageView> | { kind: "not-public" }> {
  const [row] = await db
    .update(statusPage)
    .set({ publishedAt: nowSql, version: bump(statusPage.version), updatedAt: nowSql })
    .where(
      and(
        eq(statusPage.id, id),
        eq(statusPage.organizationId, scope.organizationId),
        eq(statusPage.version, version),
        eq(statusPage.visibility, "public"),
      ),
    )
    .returning();
  if (row) return { kind: "updated", row: toStatusPageView(row) };
  const current = await getStatusPageRow(scope, id);
  if (!current) return { kind: "missing" };
  if (current.version !== version) return { kind: "conflict" };
  return { kind: "not-public" };
}

/** Take the page off the internet. The draft stays. */
export async function unpublishPage(
  scope: Scope,
  id: StatusPageId,
  version: number,
): Promise<WriteOutcome<StatusPageView>> {
  const [row] = await db
    .update(statusPage)
    .set({ publishedAt: null, version: bump(statusPage.version), updatedAt: nowSql })
    .where(ownedAt(statusPage, scope, id, version))
    .returning();
  if (row) return { kind: "updated", row: toStatusPageView(row) };
  return (await getStatusPageRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
}
