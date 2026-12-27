/**
 * Durable record of the hook commands a deployment runs (`deployment_release`).
 *
 * A hook usually migrates a database, and nothing here can undo that. So a
 * command's start is committed before it runs and its outcome after, and a
 * deployment's hooks are never run twice. When one fails, or its outcome was
 * never seen, the service does not deploy again until somebody has looked
 * (./release-recovery.ts).
 *
 * Hooks of one project run one at a time, because its services often share a
 * database. That does not cover a database shared across projects: the
 * migration tool's own lock has to.
 */
import type { DeploymentRelease, ReleaseState } from "@otterdeploy/shared/deployment-release";
import type { DeploymentId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment, deploymentRelease, resource } from "@otterdeploy/db/schema/project";
import { toTemporalInstant } from "@otterdeploy/shared/temporal";
import { Result } from "better-result";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import { publishResourceChanged } from "../project/project-event-bus";
import {
  closedRelease,
  nextRelease,
  type ReleaseChange,
  ReleaseStateError,
} from "./release-transition";

type ReleaseRow = typeof deploymentRelease.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const IN_FLIGHT = ["pending", "building"];

/** `wait`: another service's hooks are running; ask again shortly. */
export type ReleaseClaim = "claimed" | "not-needed" | "wait";

const projectLock = (projectId: string) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${`deployment-release:${projectId}`}, 0))`;

interface OpenRelease {
  release: ReleaseRow;
  resourceId: string;
  previewId: string | null;
  status: string;
  recent: boolean;
}

/** Whether something is still working on it. A post-deploy hook runs after the
 *  deployment already reads `running`, so only its age can tell. */
function isActive({ release, status, recent }: OpenRelease): boolean {
  if (release.state === "requires-attention") return false;
  return release.state === "post-deploy" ? recent : IN_FLIGHT.includes(status);
}

async function openReleases(tx: Tx, projectId: string, except: DeploymentId) {
  return tx
    .select({
      release: deploymentRelease,
      resourceId: deployment.resourceId,
      previewId: deployment.previewId,
      status: sql<string>`${deployment.status}`,
      // Longer than a build helper is allowed to live.
      recent: sql<boolean>`${deploymentRelease.startedAt} > now() - interval '1 hour'`,
    })
    .from(deploymentRelease)
    .innerJoin(deployment, eq(deployment.id, deploymentRelease.deploymentId))
    .where(
      and(
        sql`${deploymentRelease.projectId} = ${projectId}`,
        ne(deploymentRelease.state, "complete"),
        isNull(deploymentRelease.acknowledgedAt),
        ne(deploymentRelease.deploymentId, except),
      ),
    );
}

async function claim(tx: Tx, id: DeploymentId, hasHooks: boolean): Promise<ReleaseClaim> {
  const [owner] = await tx
    .select({
      projectId: resource.projectId,
      resourceId: deployment.resourceId,
      previewId: deployment.previewId,
      status: deployment.status,
    })
    .from(deployment)
    .innerJoin(resource, eq(resource.id, deployment.resourceId))
    .where(eq(deployment.id, id));
  if (!owner || !IN_FLIGHT.includes(owner.status)) {
    throw new ReleaseStateError({ message: "This deployment was stopped" });
  }
  await tx.execute(projectLock(owner.projectId));
  const [mine] = await tx
    .select({ id: deploymentRelease.deploymentId })
    .from(deploymentRelease)
    .where(eq(deploymentRelease.deploymentId, id));
  if (mine) {
    throw new ReleaseStateError({
      message: "This deployment already ran its hooks, and they are never run twice. Deploy again.",
    });
  }

  const open = await openReleases(tx, owner.projectId, id);
  let waiting = false;
  for (const other of open) {
    if (isActive(other)) {
      waiting ||= other.release.state !== "deploying";
      continue;
    }
    // Left behind by a process that died: settle it now, before judging it.
    const closed =
      other.release.state === "requires-attention" ? other.release : closedRelease(other.release);
    if (closed !== other.release) await save(tx, other.release.deploymentId, closed);
    // A preview's own database is not production's, so neither blocks the other.
    const same = other.resourceId === owner.resourceId && other.previewId === owner.previewId;
    if (same && closed.state === "requires-attention") {
      throw new ReleaseStateError({
        message: `A hook of deployment ${other.release.deploymentId} failed or was cut off. Check the database, then confirm the repair on that deployment to deploy again.`,
      });
    }
  }
  if (!hasHooks) return "not-needed";
  if (waiting) return "wait";
  await tx
    .insert(deploymentRelease)
    .values({ deploymentId: id, projectId: owner.projectId, state: "pre-deploy" });
  return "claimed";
}

function save(
  tx: Tx,
  id: DeploymentId,
  { state, steps, failedPhase, errorMessage }: Omit<Partial<ReleaseRow>, "deploymentId">,
) {
  return tx
    .update(deploymentRelease)
    .set({ state, steps, failedPhase, errorMessage })
    .where(eq(deploymentRelease.deploymentId, id));
}

/** Ask to run this deployment's hooks. An error means it must not go on. */
export function claimRelease(
  id: DeploymentId,
  hasHooks: boolean,
): Promise<Result<ReleaseClaim, ReleaseStateError>> {
  return Result.tryPromise({
    try: () => db.transaction((tx) => claim(tx, id, hasHooks)),
    catch: (cause) =>
      cause instanceof ReleaseStateError
        ? cause
        : new ReleaseStateError({ message: "Could not record the release, so no hook was run" }),
  });
}

/** Apply one change under the row's lock. Null when the deployment has no release. */
async function change(
  id: DeploymentId,
  apply: (row: ReleaseRow) => Omit<Partial<ReleaseRow>, "deploymentId"> | null,
): Promise<ReleaseState | null> {
  const state = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(deploymentRelease)
      .where(eq(deploymentRelease.deploymentId, id))
      .for("update");
    if (!row) return null;
    const next = apply(row);
    if (next === null) return row.state;
    await save(tx, id, next);
    return next.state ?? row.state;
  });
  if (state !== null) {
    const [row] = await db
      .select({ resourceId: deployment.resourceId })
      .from(deployment)
      .where(eq(deployment.id, id));
    if (row) void publishResourceChanged(row.resourceId);
  }
  return state;
}

/** Record progress. Rejects when it cannot be stored: the caller must then stop. */
export async function updateRelease(id: DeploymentId, update: ReleaseChange): Promise<void> {
  const state = await change(id, (row) => nextRelease(row, update));
  if (state === null) throw new ReleaseStateError({ message: "The release was never recorded" });
}

/** Close the release of a deployment that is over, however it ended. Null when it has none. */
export function closeRelease(id: DeploymentId): Promise<ReleaseState | null> {
  return change(id, (row) =>
    row.state === "complete" || row.state === "requires-attention" ? null : closedRelease(row),
  );
}

export async function loadReleases(
  ids: readonly DeploymentId[],
): Promise<Map<DeploymentId, DeploymentRelease>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select()
    .from(deploymentRelease)
    .where(inArray(deploymentRelease.deploymentId, [...ids]));
  return new Map(
    rows.map((row) => [
      row.deploymentId,
      {
        state: row.state,
        failedPhase: row.failedPhase,
        errorMessage: row.errorMessage,
        steps: row.steps,
        acknowledged:
          row.acknowledgedAt === null
            ? null
            : {
                by: row.acknowledgedBy ?? "",
                at: toTemporalInstant.call(row.acknowledgedAt).toString(),
                note: row.recoveryNote ?? "",
              },
      },
    ]),
  );
}
