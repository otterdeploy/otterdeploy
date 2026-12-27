/** Org-scoped queries for health checks. */
import type { HealthCheckId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import {
  type HealthCheckRow,
  type HealthCheckStateRow,
  healthCheck,
  healthCheckState,
} from "@otterdeploy/db/schema";
import { checkPairingIssues, type Uptime } from "@otterdeploy/shared/monitoring";
import { omitUndefined } from "@otterdeploy/shared/object";
import { Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";
import { log } from "evlog";

import type { CheckView } from "./contract";

import { readUptime } from "../../check-runner/history";
import { recordControlPlaneMarker } from "../../health-data/cp-markers";
import { nowMs } from "../../health-data/model";
import {
  bump,
  nowSql,
  owned,
  ownedAt,
  type Scope,
  toIso,
  type WriteOutcome,
} from "./queries-shared";

/** Days of uptime the checks list shows. */
const LIST_UPTIME_DAYS = 30;

interface CheckRecord {
  row: HealthCheckRow;
  current: HealthCheckStateRow | null;
}

function toCheckView({ row, current }: CheckRecord, uptime: Uptime): CheckView {
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    target: row.target,
    intervalSeconds: row.intervalSeconds,
    timeoutMs: row.timeoutMs,
    enabled: row.enabled,
    status: current?.checkedAt
      ? {
          state: current.state,
          since: toIso(current.since),
          checkedAt: toIso(current.checkedAt),
          latencyMs: current.latencyMs,
          message: current.message,
        }
      : null,
    uptime,
    version: row.version,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

/** The organization's checks, or one of them, each with its state and uptime. */
async function readChecks(scope: Scope, id?: HealthCheckId): Promise<CheckView[]> {
  const records: CheckRecord[] = await db
    .select({ row: healthCheck, current: healthCheckState })
    .from(healthCheck)
    .leftJoin(healthCheckState, eq(healthCheckState.checkId, healthCheck.id))
    .where(
      and(
        eq(healthCheck.organizationId, scope.organizationId),
        id === undefined ? undefined : eq(healthCheck.id, id),
      ),
    )
    .orderBy(asc(healthCheck.createdAt), asc(healthCheck.id));
  const uptime = await readUptime(
    records.map((r) => r.row.id),
    LIST_UPTIME_DAYS,
  );
  return records.map((r) => toCheckView(r, uptime.get(r.row.id) ?? { percent: null, days: [] }));
}

export function listChecks(scope: Scope): Promise<CheckView[]> {
  return readChecks(scope);
}

/** The check as a write left it. It can only be missing if it was deleted meanwhile. */
async function viewAfterWrite(scope: Scope, id: HealthCheckId): Promise<CheckView> {
  const [view] = await readChecks(scope, id);
  if (!view) throw new Error("health_check vanished after its own write");
  return view;
}

/**
 * End the history of a check (or one version of it), so its last result is not
 * counted past the moment it stopped being true. Best effort: a missed marker
 * costs at most two intervals of accuracy, never the write itself.
 */
async function endHistory(scope: Scope, id: HealthCheckId, version: number | null): Promise<void> {
  const marked = await recordControlPlaneMarker({
    kind: "check-deleted",
    organizationId: scope.organizationId,
    checkId: id,
    checkRevision: version,
    at: nowMs(),
  });
  if (marked.isErr()) {
    log.warn({ checks: { event: "tombstone-failed", check: id }, error: marked.error });
  }
}

export interface CheckInput {
  name: string;
  protocol: HealthCheckRow["protocol"];
  target: string;
  intervalSeconds: number;
  timeoutMs: number;
  enabled: boolean;
}

export async function createCheck(scope: Scope, input: CheckInput): Promise<CheckView> {
  const [row] = await db
    .insert(healthCheck)
    .values({ organizationId: scope.organizationId, ...input })
    .returning();
  if (!row) throw new Error("health_check insert returned no row");
  return viewAfterWrite(scope, row.id);
}

async function getCheckRow(scope: Scope, id: HealthCheckId): Promise<HealthCheckRow | null> {
  const [row] = await db
    .select()
    .from(healthCheck)
    .where(owned(healthCheck, scope, id));
  return row ?? null;
}

/**
 * The merged check breaks a rule that spans fields (target vs protocol,
 * timeout vs interval). A patch that changes only one field is judged against
 * the stored value of the other, so a PATCH cannot reach a state the create
 * form would have refused.
 */
export interface InvalidCheck {
  kind: "invalid";
  message: string;
}

/**
 * An edited check runs again right away. Pointed at something else, what is
 * known about the old target no longer applies.
 */
async function runAgain(before: HealthCheckRow, after: HealthCheckRow): Promise<void> {
  const retargeted = before.target !== after.target || before.protocol !== after.protocol;
  await db
    .update(healthCheckState)
    .set({
      nextRunAt: nowSql,
      ...(retargeted && {
        state: "unknown" as const,
        since: nowSql,
        checkedAt: null,
        latencyMs: null,
        message: null,
      }),
    })
    .where(eq(healthCheckState.checkId, after.id));
}

export async function updateCheck(
  scope: Scope,
  id: HealthCheckId,
  version: number,
  patch: Partial<CheckInput>,
): Promise<WriteOutcome<CheckView> | InvalidCheck> {
  const current = await getCheckRow(scope, id);
  if (!current) return { kind: "missing" };
  if (current.version !== version) return { kind: "conflict" };
  const [issue] = checkPairingIssues({ ...current, ...omitUndefined(patch) });
  if (issue) return { kind: "invalid", message: issue.message };
  const [row] = await db
    .update(healthCheck)
    .set({ ...omitUndefined(patch), version: bump(healthCheck.version), updatedAt: nowSql })
    .where(ownedAt(healthCheck, scope, id, version))
    .returning();
  if (row) {
    await Promise.all([runAgain(current, row), endHistory(scope, id, version)]);
    return { kind: "updated", row: await viewAfterWrite(scope, id) };
  }
  return (await getCheckRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
}

export async function deleteCheck(
  scope: Scope,
  id: HealthCheckId,
  version: number,
): Promise<WriteOutcome<HealthCheckId>> {
  const [row] = await db
    .delete(healthCheck)
    .where(ownedAt(healthCheck, scope, id, version))
    .returning({ id: healthCheck.id });
  if (row) {
    await endHistory(scope, id, null);
    return { kind: "updated", row: row.id };
  }
  return (await getCheckRow(scope, id)) ? { kind: "conflict" } : { kind: "missing" };
}
