/**
 * The schedule and the current state of every check, in `health_check_state`.
 *
 * Claiming a round moves `next_run_at` one interval ahead in the same
 * statement, so however many processes look, each round is run by one of them.
 * A process that dies mid-round loses that round; uptime shows it as unknown,
 * never as up or down.
 */
import type { HealthCheckId, OrganizationId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import {
  healthCheck,
  healthCheckState,
  maintenanceComponent,
  maintenanceWindow,
  statusPageComponent,
} from "@otterdeploy/db/schema";
import { type CheckProtocol, type CheckState } from "@otterdeploy/shared/monitoring";
import { and, asc, eq, exists, gt, isNull, lte, or, sql } from "drizzle-orm";

import type { ProbeOutcome } from "./probe";

export interface DueCheck {
  id: HealthCheckId;
  organizationId: OrganizationId;
  name: string;
  protocol: CheckProtocol;
  target: string;
  intervalSeconds: number;
  timeoutMs: number;
  /** The check's version when the round started: its result belongs to it. */
  version: number;
}

/** Take up to `limit` rounds that are due. */
export function claimDueChecks(limit: number): Promise<DueCheck[]> {
  if (limit <= 0) return Promise.resolve([]);
  return db.transaction(async (tx) => {
    const due = await tx
      .select({
        id: healthCheck.id,
        organizationId: healthCheck.organizationId,
        name: healthCheck.name,
        protocol: healthCheck.protocol,
        target: healthCheck.target,
        intervalSeconds: healthCheck.intervalSeconds,
        timeoutMs: healthCheck.timeoutMs,
        version: healthCheck.version,
      })
      .from(healthCheck)
      .leftJoin(healthCheckState, eq(healthCheckState.checkId, healthCheck.id))
      .where(
        and(
          eq(healthCheck.enabled, true),
          or(isNull(healthCheckState.checkId), lte(healthCheckState.nextRunAt, sql`now()`)),
        ),
      )
      .orderBy(sql`${healthCheckState.nextRunAt} asc nulls first`, asc(healthCheck.id))
      .limit(limit)
      .for("update", { of: healthCheck, skipLocked: true });

    const claimed: DueCheck[] = [];
    for (const check of due) {
      const nextRunAt = sql`now() + make_interval(secs => ${check.intervalSeconds})`;
      const won = await tx
        .insert(healthCheckState)
        .values({ checkId: check.id, nextRunAt })
        .onConflictDoUpdate({
          target: healthCheckState.checkId,
          set: { nextRunAt },
          // Another process may have claimed it between our read and our lock.
          setWhere: lte(healthCheckState.nextRunAt, sql`now()`),
        })
        .returning({ id: healthCheckState.checkId });
      if (won.length > 0) claimed.push(check);
    }
    return claimed;
  });
}

export interface Settled {
  changed: boolean;
  /** Set when subscribers should hear about it now: what they last heard, and what is true. */
  announce: { from: CheckState; to: CheckState } | null;
}

/** Whether a component bound to this check is inside a maintenance window now. */
const underMaintenance = (checkId: HealthCheckId) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(maintenanceWindow)
      .innerJoin(
        maintenanceComponent,
        eq(maintenanceComponent.maintenanceWindowId, maintenanceWindow.id),
      )
      .innerJoin(statusPageComponent, eq(statusPageComponent.id, maintenanceComponent.componentId))
      .where(
        and(
          eq(statusPageComponent.checkId, checkId),
          lte(maintenanceWindow.startsAt, sql`now()`),
          gt(maintenanceWindow.endsAt, sql`now()`),
        ),
      ),
  );

/**
 * Record what a round said. Null when the result no longer belongs to
 * anything: the check was edited, turned off or deleted while it ran.
 */
export function settleRound(check: DueCheck, outcome: ProbeOutcome): Promise<Settled | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        state: healthCheckState.state,
        notifiedState: healthCheckState.notifiedState,
        quiet: sql<boolean>`${underMaintenance(check.id)}`,
      })
      .from(healthCheckState)
      .innerJoin(healthCheck, eq(healthCheck.id, healthCheckState.checkId))
      .where(
        and(
          eq(healthCheck.id, check.id),
          eq(healthCheck.version, check.version),
          eq(healthCheck.enabled, true),
        ),
      )
      .for("update", { of: healthCheckState });
    if (!current) return null;

    const changed = current.state !== outcome.state;
    const announce =
      !current.quiet && outcome.state !== "unknown" && outcome.state !== current.notifiedState
        ? { from: current.notifiedState, to: outcome.state }
        : null;
    await tx
      .update(healthCheckState)
      .set({
        state: outcome.state,
        checkedAt: sql`now()`,
        latencyMs: outcome.latencyMs,
        message: outcome.message,
        ...(changed && { since: sql`now()` }),
        ...(announce && { notifiedState: announce.to }),
      })
      .where(eq(healthCheckState.checkId, check.id));
    return { changed, announce };
  });
}
