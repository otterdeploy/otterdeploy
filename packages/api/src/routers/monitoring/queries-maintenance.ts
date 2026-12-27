/** Org-scoped queries for maintenance windows and the components they cover. */
import type { MaintenanceWindowId, StatusPageComponentId } from "@otterdeploy/shared/id";
import type { z } from "zod";

import { db } from "@otterdeploy/db";
import {
  type MaintenanceWindowRow,
  maintenanceComponent,
  maintenanceWindow,
} from "@otterdeploy/db/schema";
import { omitUndefined } from "@otterdeploy/shared/object";
import { Temporal } from "@otterdeploy/shared/temporal";
import { desc, eq, inArray } from "drizzle-orm";

import type { maintenanceWindowSchema } from "./contract";

import {
  bump,
  componentsBelongToOrg,
  instantSql,
  nowSql,
  type ForeignReference,
  type Scope,
  toIso,
  type WriteOutcome,
  owned,
  ownedAt,
} from "./queries-shared";

export type MaintenanceView = z.infer<typeof maintenanceWindowSchema>;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function toMaintenanceView(
  row: MaintenanceWindowRow,
  componentIds: StatusPageComponentId[],
): MaintenanceView {
  return {
    id: row.id,
    title: row.title,
    message: row.message,
    startsAt: toIso(row.startsAt),
    endsAt: toIso(row.endsAt),
    componentIds,
    version: row.version,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

async function componentIdsByWindow(
  ids: readonly MaintenanceWindowId[],
): Promise<Map<MaintenanceWindowId, StatusPageComponentId[]>> {
  const map = new Map<MaintenanceWindowId, StatusPageComponentId[]>();
  if (ids.length === 0) return map;
  const rows = await db
    .select()
    .from(maintenanceComponent)
    .where(inArray(maintenanceComponent.maintenanceWindowId, [...ids]));
  for (const row of rows) {
    const list = map.get(row.maintenanceWindowId) ?? [];
    list.push(row.componentId);
    map.set(row.maintenanceWindowId, list);
  }
  return map;
}

export async function listMaintenance(scope: Scope): Promise<MaintenanceView[]> {
  const rows = await db
    .select()
    .from(maintenanceWindow)
    .where(eq(maintenanceWindow.organizationId, scope.organizationId))
    .orderBy(desc(maintenanceWindow.startsAt), desc(maintenanceWindow.id));
  const components = await componentIdsByWindow(rows.map((r) => r.id));
  return rows.map((r) => toMaintenanceView(r, components.get(r.id) ?? []));
}

async function getWindowRow(
  scope: Scope,
  id: MaintenanceWindowId,
): Promise<MaintenanceWindowRow | null> {
  const [row] = await db
    .select()
    .from(maintenanceWindow)
    .where(owned(maintenanceWindow, scope, id));
  return row ?? null;
}

async function getMaintenanceView(
  scope: Scope,
  id: MaintenanceWindowId,
): Promise<MaintenanceView | null> {
  const row = await getWindowRow(scope, id);
  if (!row) return null;
  const components = await componentIdsByWindow([id]);
  return toMaintenanceView(row, components.get(id) ?? []);
}

async function setWindowComponents(
  tx: Tx,
  maintenanceWindowId: MaintenanceWindowId,
  componentIds: readonly StatusPageComponentId[],
): Promise<void> {
  await tx
    .delete(maintenanceComponent)
    .where(eq(maintenanceComponent.maintenanceWindowId, maintenanceWindowId));
  const unique = [...new Set(componentIds)];
  if (unique.length > 0) {
    await tx
      .insert(maintenanceComponent)
      .values(unique.map((componentId) => ({ maintenanceWindowId, componentId })));
  }
}

export interface CreateMaintenanceInput {
  title: string;
  message: string;
  startsAt: string;
  endsAt: string;
  componentIds: StatusPageComponentId[];
}

export type MaintenanceCreateOutcome = { kind: "created"; row: MaintenanceView } | ForeignReference;

export async function createMaintenance(
  scope: Scope,
  input: CreateMaintenanceInput,
): Promise<MaintenanceCreateOutcome> {
  if (!(await componentsBelongToOrg(scope, input.componentIds))) {
    return { kind: "foreign-reference" };
  }
  const id = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(maintenanceWindow)
      .values({
        organizationId: scope.organizationId,
        title: input.title,
        message: input.message,
        startsAt: instantSql(input.startsAt),
        endsAt: instantSql(input.endsAt),
      })
      .returning({ id: maintenanceWindow.id });
    if (!row) throw new Error("maintenance_window insert returned no row");
    await setWindowComponents(tx, row.id, input.componentIds);
    return row.id;
  });
  const view = await getMaintenanceView(scope, id);
  if (!view) throw new Error("maintenance window vanished after insert");
  return { kind: "created", row: view };
}

export interface MaintenancePatch {
  title?: string;
  message?: string;
  startsAt?: string;
  endsAt?: string;
  componentIds?: StatusPageComponentId[];
}

export type MaintenanceUpdateOutcome =
  | WriteOutcome<MaintenanceView>
  | ForeignReference
  /** The merged start/end would run backwards. */
  | { kind: "inverted-range" };

export async function updateMaintenance(
  scope: Scope,
  id: MaintenanceWindowId,
  version: number,
  patch: MaintenancePatch,
): Promise<MaintenanceUpdateOutcome> {
  if (patch.componentIds && !(await componentsBelongToOrg(scope, patch.componentIds))) {
    return { kind: "foreign-reference" };
  }
  const current = await getWindowRow(scope, id);
  if (!current) return { kind: "missing" };
  if (current.version !== version) return { kind: "conflict" };
  // The range rule has to see the merged pair: a patch that moves only the
  // start can still invert the window the row already has.
  const startsAt = patch.startsAt ?? toIso(current.startsAt);
  const endsAt = patch.endsAt ?? toIso(current.endsAt);
  if (Temporal.Instant.compare(endsAt, startsAt) <= 0) return { kind: "inverted-range" };

  const written = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(maintenanceWindow)
      .set({
        ...omitUndefined({ title: patch.title, message: patch.message }),
        ...(patch.startsAt ? { startsAt: instantSql(patch.startsAt) } : {}),
        ...(patch.endsAt ? { endsAt: instantSql(patch.endsAt) } : {}),
        version: bump(maintenanceWindow.version),
        updatedAt: nowSql,
      })
      .where(ownedAt(maintenanceWindow, scope, id, version))
      .returning({ id: maintenanceWindow.id });
    if (!row) return false;
    if (patch.componentIds) await setWindowComponents(tx, id, patch.componentIds);
    return true;
  });
  // The version check above read the row a moment ago; a writer can still
  // land in between, so the statement's own predicate has the final word.
  if (!written) return (await getWindowRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
  const view = await getMaintenanceView(scope, id);
  if (!view) throw new Error("maintenance window vanished after update");
  return { kind: "updated", row: view };
}

export async function deleteMaintenance(
  scope: Scope,
  id: MaintenanceWindowId,
  version: number,
): Promise<WriteOutcome<MaintenanceWindowId>> {
  const [row] = await db
    .delete(maintenanceWindow)
    .where(ownedAt(maintenanceWindow, scope, id, version))
    .returning({ id: maintenanceWindow.id });
  if (row) return { kind: "updated", row: row.id };
  return (await getWindowRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
}
