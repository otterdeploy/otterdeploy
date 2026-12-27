/**
 * Org-scoped queries for incidents: the header row, the append-only update
 * timeline, and the components each incident touches.
 */
import type { IncidentId, StatusPageComponentId } from "@otterdeploy/shared/id";
import type { IncidentStatus } from "@otterdeploy/shared/monitoring";

import { db } from "@otterdeploy/db";
import {
  type IncidentRow,
  incident,
  incidentComponent,
  incidentUpdate,
} from "@otterdeploy/db/schema";
import { omitUndefined } from "@otterdeploy/shared/object";
import { asc, desc, eq } from "drizzle-orm";

import {
  componentIdsByIncident,
  type IncidentDetail,
  type IncidentView,
  toIncidentUpdateView,
  toIncidentView,
} from "./incident-views";
import {
  bump,
  componentsBelongToOrg,
  instantSql,
  nowSql,
  type ForeignReference,
  type Scope,
  type WriteOutcome,
  owned,
  ownedAt,
} from "./queries-shared";

export type { IncidentDetail, IncidentView } from "./incident-views";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function listIncidents(scope: Scope): Promise<IncidentView[]> {
  const rows = await db
    .select()
    .from(incident)
    .where(eq(incident.organizationId, scope.organizationId))
    .orderBy(desc(incident.startedAt), desc(incident.id));
  const components = await componentIdsByIncident(rows.map((r) => r.id));
  return rows.map((r) => toIncidentView(r, components.get(r.id) ?? []));
}

async function getIncidentRow(scope: Scope, id: IncidentId): Promise<IncidentRow | null> {
  const [row] = await db
    .select()
    .from(incident)
    .where(owned(incident, scope, id));
  return row ?? null;
}

export async function getIncidentDetail(
  scope: Scope,
  id: IncidentId,
): Promise<IncidentDetail | null> {
  const row = await getIncidentRow(scope, id);
  if (!row) return null;
  const [components, updates] = await Promise.all([
    componentIdsByIncident([id]),
    db
      .select()
      .from(incidentUpdate)
      .where(eq(incidentUpdate.incidentId, id))
      .orderBy(asc(incidentUpdate.createdAt), asc(incidentUpdate.id)),
  ]);
  return {
    ...toIncidentView(row, components.get(id) ?? []),
    updates: updates.map(toIncidentUpdateView),
  };
}

/** Replace the incident's component set inside a transaction. */
async function setIncidentComponents(
  tx: Tx,
  incidentId: IncidentId,
  componentIds: readonly StatusPageComponentId[],
): Promise<void> {
  await tx.delete(incidentComponent).where(eq(incidentComponent.incidentId, incidentId));
  const unique = [...new Set(componentIds)];
  if (unique.length > 0) {
    await tx
      .insert(incidentComponent)
      .values(unique.map((componentId) => ({ incidentId, componentId })));
  }
}

export interface CreateIncidentInput {
  title: string;
  status: IncidentStatus;
  message: string;
  componentIds: StatusPageComponentId[];
  startedAt?: string;
}

export type IncidentCreateOutcome = { kind: "created"; row: IncidentDetail } | ForeignReference;

export async function createIncident(
  scope: Scope,
  input: CreateIncidentInput,
): Promise<IncidentCreateOutcome> {
  if (!(await componentsBelongToOrg(scope, input.componentIds))) {
    return { kind: "foreign-reference" };
  }
  const id = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(incident)
      .values({
        organizationId: scope.organizationId,
        title: input.title,
        status: input.status,
        ...(input.startedAt ? { startedAt: instantSql(input.startedAt) } : {}),
        resolvedAt: input.status === "resolved" ? nowSql : null,
      })
      .returning({ id: incident.id });
    if (!row) throw new Error("incident insert returned no row");
    await tx.insert(incidentUpdate).values({
      incidentId: row.id,
      organizationId: scope.organizationId,
      status: input.status,
      message: input.message,
    });
    await setIncidentComponents(tx, row.id, input.componentIds);
    return row.id;
  });
  const detail = await getIncidentDetail(scope, id);
  if (!detail) throw new Error("incident vanished after insert");
  return { kind: "created", row: detail };
}

export interface IncidentPatch {
  title?: string;
  postmortem?: string;
  componentIds?: StatusPageComponentId[];
  startedAt?: string;
}

export async function updateIncident(
  scope: Scope,
  id: IncidentId,
  version: number,
  patch: IncidentPatch,
): Promise<WriteOutcome<IncidentDetail> | ForeignReference> {
  if (patch.componentIds && !(await componentsBelongToOrg(scope, patch.componentIds))) {
    return { kind: "foreign-reference" };
  }
  const written = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(incident)
      .set({
        ...omitUndefined({ title: patch.title, postmortem: patch.postmortem }),
        ...(patch.startedAt ? { startedAt: instantSql(patch.startedAt) } : {}),
        version: bump(incident.version),
        updatedAt: nowSql,
      })
      .where(ownedAt(incident, scope, id, version))
      .returning({ id: incident.id });
    if (!row) return false;
    if (patch.componentIds) await setIncidentComponents(tx, id, patch.componentIds);
    return true;
  });
  if (!written) {
    return (await getIncidentRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
  }
  const detail = await getIncidentDetail(scope, id);
  if (!detail) throw new Error("incident vanished after update");
  return { kind: "updated", row: detail };
}

/**
 * Append an update and move the header with it. Resolving stamps
 * `resolvedAt`; any later non-resolved update clears it (the incident is open
 * again) so the public page's "resolved N hours ago" is never stale.
 */
export async function addIncidentUpdate(
  scope: Scope,
  incidentId: IncidentId,
  version: number,
  input: { status: IncidentStatus; message: string },
): Promise<WriteOutcome<IncidentDetail>> {
  const written = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(incident)
      .set({
        status: input.status,
        resolvedAt: input.status === "resolved" ? nowSql : null,
        version: bump(incident.version),
        updatedAt: nowSql,
      })
      .where(ownedAt(incident, scope, incidentId, version))
      .returning({ id: incident.id });
    if (!row) return false;
    await tx.insert(incidentUpdate).values({
      incidentId,
      organizationId: scope.organizationId,
      status: input.status,
      message: input.message,
    });
    return true;
  });
  if (!written) {
    return (await getIncidentRow(scope, incidentId)) ? { kind: "conflict" } : { kind: "missing" };
  }
  const detail = await getIncidentDetail(scope, incidentId);
  if (!detail) throw new Error("incident vanished after update");
  return { kind: "updated", row: detail };
}

export async function deleteIncident(
  scope: Scope,
  id: IncidentId,
  version: number,
): Promise<WriteOutcome<IncidentId>> {
  const rows = await db
    .delete(incident)
    .where(ownedAt(incident, scope, id, version))
    .returning({ id: incident.id });
  const [row] = rows;
  if (row) return { kind: "updated", row: row.id };
  return (await getIncidentRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
}
