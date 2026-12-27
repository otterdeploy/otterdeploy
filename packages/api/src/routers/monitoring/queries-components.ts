/**
 * Org-scoped queries for the components of a status page: the rows the public
 * reads, in display order, each optionally bound to one of the organization's
 * checks.
 */
import type { HealthCheckId, StatusPageComponentId, StatusPageId } from "@otterdeploy/shared/id";
import type { z } from "zod";

import { db } from "@otterdeploy/db";
import { type StatusPageComponentRow, statusPageComponent } from "@otterdeploy/db/schema";
import { omitUndefined } from "@otterdeploy/shared/object";
import { and, asc, eq, sql } from "drizzle-orm";

import type { statusPageComponentSchema } from "./contract";

import {
  bump,
  checkBelongsToOrg,
  type CreateOutcome,
  type ForeignReference,
  nowSql,
  pageExists,
  type Scope,
  toIso,
  type WriteOutcome,
  owned,
  ownedAt,
} from "./queries-shared";

export type ComponentView = z.infer<typeof statusPageComponentSchema>;

function toComponentView(row: StatusPageComponentRow): ComponentView {
  return {
    id: row.id,
    statusPageId: row.statusPageId,
    name: row.name,
    position: row.position,
    checkId: row.checkId,
    version: row.version,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

// ─── Components ───────────────────────────────────────────────────────────

export async function listComponents(
  scope: Scope,
  statusPageId: StatusPageId,
): Promise<ComponentView[]> {
  const rows = await db
    .select()
    .from(statusPageComponent)
    .where(
      and(
        eq(statusPageComponent.statusPageId, statusPageId),
        eq(statusPageComponent.organizationId, scope.organizationId),
      ),
    )
    .orderBy(
      asc(statusPageComponent.position),
      asc(statusPageComponent.createdAt),
      asc(statusPageComponent.id),
    );
  return rows.map(toComponentView);
}

export async function createComponent(
  scope: Scope,
  input: { statusPageId: StatusPageId; name: string; checkId: HealthCheckId | null },
): Promise<CreateOutcome<ComponentView> | ForeignReference> {
  if (!(await pageExists(scope, input.statusPageId))) return { kind: "missing" };
  if (input.checkId && !(await checkBelongsToOrg(scope, input.checkId))) {
    return { kind: "foreign-reference" };
  }
  const [row] = await db
    .insert(statusPageComponent)
    .values({
      organizationId: scope.organizationId,
      statusPageId: input.statusPageId,
      name: input.name,
      checkId: input.checkId,
      // Append to the end: one past the current maximum on this page.
      position: sql`(select coalesce(max(${statusPageComponent.position}), -1) + 1 from ${statusPageComponent} where ${statusPageComponent.statusPageId} = ${input.statusPageId})`,
    })
    .returning();
  if (!row) throw new Error("status_page_component insert returned no row");
  return { kind: "created", row: toComponentView(row) };
}

async function getComponentRow(
  scope: Scope,
  id: StatusPageComponentId,
): Promise<StatusPageComponentRow | null> {
  const [row] = await db
    .select()
    .from(statusPageComponent)
    .where(owned(statusPageComponent, scope, id));
  return row ?? null;
}

/**
 * Edit a component. A `position` moves it within its page: the siblings are
 * renumbered 0..n-1 in the same transaction so positions stay dense and two
 * concurrent moves cannot leave a gap or a tie.
 */
export async function updateComponent(
  scope: Scope,
  id: StatusPageComponentId,
  version: number,
  patch: { name?: string; checkId?: HealthCheckId | null; position?: number },
): Promise<WriteOutcome<ComponentView> | ForeignReference> {
  if (patch.checkId && !(await checkBelongsToOrg(scope, patch.checkId))) {
    return { kind: "foreign-reference" };
  }
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(statusPageComponent)
      .set({
        ...omitUndefined({ name: patch.name, checkId: patch.checkId }),
        version: bump(statusPageComponent.version),
        updatedAt: nowSql,
      })
      .where(ownedAt(statusPageComponent, scope, id, version))
      .returning();
    if (!row) {
      return (await getComponentRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
    }
    if (patch.position === undefined) return { kind: "updated", row: toComponentView(row) };

    const siblings = await tx
      .select({ id: statusPageComponent.id })
      .from(statusPageComponent)
      .where(eq(statusPageComponent.statusPageId, row.statusPageId))
      .orderBy(
        asc(statusPageComponent.position),
        asc(statusPageComponent.createdAt),
        asc(statusPageComponent.id),
      );
    const order = siblings.map((s) => s.id).filter((sid) => sid !== id);
    const target = Math.min(patch.position, order.length);
    order.splice(target, 0, id);
    for (const [position, componentId] of order.entries()) {
      await tx
        .update(statusPageComponent)
        .set({ position })
        .where(eq(statusPageComponent.id, componentId));
    }
    return { kind: "updated", row: toComponentView({ ...row, position: target }) };
  });
}

export async function deleteComponent(
  scope: Scope,
  id: StatusPageComponentId,
  version: number,
): Promise<WriteOutcome<StatusPageComponentId>> {
  const [row] = await db
    .delete(statusPageComponent)
    .where(ownedAt(statusPageComponent, scope, id, version))
    .returning({ id: statusPageComponent.id });
  if (row) return { kind: "updated", row: row.id };
  return (await getComponentRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
}
