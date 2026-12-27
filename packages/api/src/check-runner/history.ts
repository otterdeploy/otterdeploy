/**
 * Check results over time. Every round goes into the health data ledger with
 * the control plane as its source, and uptime is read back from the daily
 * rollups built on it (../health-data). Time nobody measured is unknown: it is
 * left out of the percentage, never counted as up.
 */
import type { HealthCheckId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { healthProbeR1d, healthSeries } from "@otterdeploy/db/schema/health-data";
import { CAUSES, OUTCOMES } from "@otterdeploy/otterd-proto";
import { type CheckState, type Uptime, type UptimeDay } from "@otterdeploy/shared/monitoring";
import { Temporal } from "@otterdeploy/shared/temporal";
import { and, eq, gte, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import type { ProbeOutcome } from "./probe";
import type { DueCheck } from "./state";

import { Ingestor } from "../health-data/ingest";
import { DAY, floorTo, MINUTE, nowMs, STATE } from "../health-data/model";

const RECORDED = {
  up: { state: STATE.healthy, outcome: "success", cause: "ok" },
  degraded: { state: STATE.degraded, outcome: "success", cause: "cert_expiring" },
  down: { state: STATE.down, outcome: "target-failure", cause: "target_unreachable" },
  unknown: { state: STATE.unknown, outcome: "configuration-error", cause: "invalid_target" },
} as const satisfies Record<
  CheckState,
  { state: number; outcome: (typeof OUTCOMES)[number]; cause: (typeof CAUSES)[number] }
>;

/** One boot per process, so a restarted process may number its rounds from 0. */
const source = { sourceNodeId: "#check-runner", nodeEpoch: 0, bootId: randomUUID() };
const ingestor = new Ingestor();
let sequence = 0;

/** How long a result speaks for: through one missed round, then unknown. */
const ttlOf = (check: DueCheck): number =>
  check.intervalSeconds * 2_000 + check.timeoutMs * 2 + MINUTE;

/** Append one finished round to the ledger. */
export function recordRound(check: DueCheck, outcome: ProbeOutcome, at = nowMs()) {
  const recorded = RECORDED[outcome.state];
  const seq = sequence++;
  return ingestor.ingest({
    source,
    batchId: null,
    live: true,
    markers: [],
    records: [
      {
        series: {
          kind: "probe",
          organizationId: check.organizationId,
          sourceNodeId: source.sourceNodeId,
          checkId: check.id,
          checkRevision: check.version,
          subjectId: check.id,
          generation: null,
          attemptId: null,
          vantage: "fleet",
        },
        t: at,
        seq,
        state: recorded.state,
        uncMs: 0,
        ttlMs: ttlOf(check),
        latUs: outcome.latencyMs === null ? null : outcome.latencyMs * 1_000,
        attUs: null,
        vals: null,
        probe: {
          round: seq,
          outcome: OUTCOMES.indexOf(recorded.outcome),
          cause: CAUSES.indexOf(recorded.cause),
          detail: outcome.message === null ? {} : { message: outcome.message },
        },
      },
    ],
  });
}

interface Spent {
  up: number;
  degraded: number;
  down: number;
}

/** Milliseconds in each known state, maintenance left out. `dur` is the rollup's vector. */
function spentOf(dur: readonly number[]): Spent {
  const outside = (i: number) => Math.max(0, (dur[i] ?? 0) - (dur[i + 4] ?? 0));
  return { up: outside(0), degraded: outside(1), down: outside(2) };
}

const add = (a: Spent, b: Spent): Spent => ({
  up: a.up + b.up,
  degraded: a.degraded + b.degraded,
  down: a.down + b.down,
});

/** Answering counts as up, even when something needs attention. Null when nothing was measured. */
function percentOf(spent: Spent): number | null {
  const known = spent.up + spent.degraded + spent.down;
  // Floored, so 99.999% down to one failed round never rounds up to 100.
  return known === 0 ? null : Math.floor(((spent.up + spent.degraded) / known) * 100_000) / 1_000;
}

function worstOf(spent: Spent): CheckState {
  if (spent.down > 0) return "down";
  if (spent.degraded > 0) return "degraded";
  return spent.up > 0 ? "up" : "unknown";
}

/** Uptime over the last `days` UTC days, today included, for each check asked about. */
export async function readUptime(
  checkIds: readonly HealthCheckId[],
  days: number,
  now = nowMs(),
): Promise<Map<string, Uptime>> {
  const today = floorTo(now, DAY);
  const first = today - (days - 1) * DAY;
  const rows =
    checkIds.length === 0
      ? []
      : await db
          .select({
            checkId: healthSeries.checkId,
            bucket: healthProbeR1d.bucket,
            dur: healthProbeR1d.durMs,
          })
          .from(healthProbeR1d)
          .innerJoin(healthSeries, eq(healthSeries.id, healthProbeR1d.seriesId))
          .where(
            and(inArray(healthSeries.checkId, [...checkIds]), gte(healthProbeR1d.bucket, first)),
          );
  // Each edit of a check starts a new series, so one day can have several rows.
  const byDay = new Map<string, Spent>();
  for (const row of rows) {
    const key = `${row.checkId}:${row.bucket}`;
    const before = byDay.get(key);
    const spent = spentOf(row.dur);
    byDay.set(key, before ? add(before, spent) : spent);
  }
  const uptime = new Map<string, Uptime>();
  for (const id of checkIds) {
    let total: Spent = { up: 0, degraded: 0, down: 0 };
    const list: UptimeDay[] = [];
    for (let bucket = first; bucket <= today; bucket += DAY) {
      const spent = byDay.get(`${id}:${bucket}`) ?? { up: 0, degraded: 0, down: 0 };
      total = add(total, spent);
      list.push({
        date: Temporal.Instant.fromEpochMilliseconds(bucket).toString().slice(0, 10),
        state: worstOf(spent),
        percent: percentOf(spent),
      });
    }
    uptime.set(id, { percent: percentOf(total), days: list });
  }
  return uptime;
}
