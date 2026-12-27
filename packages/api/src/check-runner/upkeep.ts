/**
 * What keeps the health data ledger usable: partitions created ahead, rollups
 * built from new rounds, old data dropped, and maintenance windows marked so
 * uptime can leave them out.
 */
import { db } from "@otterdeploy/db";
import {
  maintenanceComponent,
  maintenanceWindow,
  statusPageComponent,
} from "@otterdeploy/db/schema";
import { DATA_ROOT } from "@otterdeploy/shared/paths";
import { toTemporalInstant } from "@otterdeploy/shared/temporal";
import { Result } from "better-result";
import { and, eq, isNotNull, lte, sql } from "drizzle-orm";
import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";

import { recordControlPlaneMarker } from "../health-data/cp-markers";
import { nowMs } from "../health-data/model";
import { type DiskReading, runRetention } from "../health-data/retention";
import { runRollupPass } from "../health-data/rollup";

/** A backlog is worked off over several ticks rather than in one long pass. */
const MAX_ROLLUP_PASSES = 5;

async function readDisk(): Promise<DiskReading> {
  const path = existsSync(DATA_ROOT) ? DATA_ROOT : "/";
  const read = await Result.tryPromise({ try: () => statfs(path), catch: () => null });
  // Unreadable is not full: never shorten history on a guess.
  if (read.isErr()) return { freeBytes: 1, totalBytes: 1 };
  return {
    freeBytes: read.value.bavail * read.value.bsize,
    totalBytes: read.value.blocks * read.value.bsize,
  };
}

/** Create the partitions rounds are about to land in, and drop expired ones. */
export async function keepHistory(): Promise<void> {
  const kept = await runRetention({ now: nowMs(), disk: await readDisk() });
  if (kept.isErr()) throw kept.error;
}

/** Fold new rounds into the rollups uptime is read from. */
export async function rollUp(): Promise<void> {
  for (let pass = 0; pass < MAX_ROLLUP_PASSES; pass++) {
    const done = await runRollupPass();
    if (done.isErr()) throw done.error;
    if (done.value.series === 0) return;
  }
}

/**
 * Mark the start and end of maintenance windows on the checks they cover.
 * Markers are idempotent, so re-sending the recent ones each tick is how a
 * window that began while this process was down is still recorded.
 */
export async function markMaintenance(): Promise<void> {
  const rows = await db
    .selectDistinct({
      organizationId: maintenanceWindow.organizationId,
      startsAt: maintenanceWindow.startsAt,
      endsAt: maintenanceWindow.endsAt,
      checkId: statusPageComponent.checkId,
      ended: sql<boolean>`${maintenanceWindow.endsAt} <= now()`,
    })
    .from(maintenanceWindow)
    .innerJoin(
      maintenanceComponent,
      eq(maintenanceComponent.maintenanceWindowId, maintenanceWindow.id),
    )
    .innerJoin(statusPageComponent, eq(statusPageComponent.id, maintenanceComponent.componentId))
    .where(
      and(
        isNotNull(statusPageComponent.checkId),
        lte(maintenanceWindow.startsAt, sql`now()`),
        sql`${maintenanceWindow.endsAt} > now() - interval '1 day'`,
      ),
    );
  for (const row of rows) {
    if (row.checkId === null) continue;
    const scope = { checkId: row.checkId, checkRevision: null };
    const at = (value: Date) => toTemporalInstant.call(value).epochMilliseconds;
    const edges = [
      { kind: "maintenance-start" as const, at: at(row.startsAt) },
      ...(row.ended ? [{ kind: "maintenance-end" as const, at: at(row.endsAt) }] : []),
    ];
    for (const edge of edges) {
      const marked = await recordControlPlaneMarker({
        ...edge,
        organizationId: row.organizationId,
        scope,
      });
      if (marked.isErr()) throw marked.error;
    }
  }
}
