/** Row-to-view mapping for incidents, their timeline and their component links. */
import type { IncidentId, StatusPageComponentId } from "@otterdeploy/shared/id";
import type { z } from "zod";

import { db } from "@otterdeploy/db";
import {
  type IncidentRow,
  type IncidentUpdateRow,
  incidentComponent,
} from "@otterdeploy/db/schema";
import { inArray } from "drizzle-orm";

import type { incidentDetailSchema, incidentSchema, incidentUpdateSchema } from "./contract";

import { toIso, toIsoOrNull } from "./queries-shared";

export type IncidentView = z.infer<typeof incidentSchema>;
export type IncidentDetail = z.infer<typeof incidentDetailSchema>;
export type IncidentUpdateView = z.infer<typeof incidentUpdateSchema>;

export function toIncidentView(
  row: IncidentRow,
  componentIds: StatusPageComponentId[],
): IncidentView {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    startedAt: toIso(row.startedAt),
    resolvedAt: toIsoOrNull(row.resolvedAt),
    postmortem: row.postmortem,
    componentIds,
    version: row.version,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

export function toIncidentUpdateView(row: IncidentUpdateRow): IncidentUpdateView {
  return {
    id: row.id,
    incidentId: row.incidentId,
    status: row.status,
    message: row.message,
    createdAt: toIso(row.createdAt),
  };
}

/** Component ids per incident, for a set of incidents. */
export async function componentIdsByIncident(
  ids: readonly IncidentId[],
): Promise<Map<IncidentId, StatusPageComponentId[]>> {
  const map = new Map<IncidentId, StatusPageComponentId[]>();
  if (ids.length === 0) return map;
  const rows = await db
    .select()
    .from(incidentComponent)
    .where(inArray(incidentComponent.incidentId, [...ids]));
  for (const row of rows) {
    const list = map.get(row.incidentId) ?? [];
    list.push(row.componentId);
    map.set(row.incidentId, list);
  }
  return map;
}
