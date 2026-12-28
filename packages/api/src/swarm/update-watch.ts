/**
 * Watching a swarm rolling update to its real end.
 *
 * The update itself is already start-first with `FailureAction: rollback`
 * (internals.ts): swarm starts the new task, waits for it to be running (and
 * healthy, when it has a healthcheck), stops the old one, and rolls back when
 * the new task fails inside the `Monitor` window. What was missing was the
 * caller listening: it returned on the first `running` task it saw, which
 * during a start-first update is usually the OLD one, so a rollout swarm was
 * about to roll back read "running".
 *
 * Now the driver waits on the service's `UpdateStatus` until swarm says
 * `completed` or that it rolled back. A service with a port and no declared
 * healthcheck then gets the edge port probe swarm cannot do itself; if nothing
 * answers on the port the update is rolled back (`rollback=previous`). That
 * check runs after swarm's cutover, so declaring a healthcheck is what makes it
 * a pre-cutover gate on swarm.
 *
 * Two things end the wait early. The service no longer has the spec this
 * update wrote: someone changed it since (a pause, another process's rollout,
 * `docker service scale`), so its fate is theirs, and above all it must not be
 * rolled back, which would undo THEIR change. Or the caller let go (its
 * signal): what runs is reported as it stands and nothing more is written.
 */
import type { Docker, ServiceSpec } from "@otterdeploy/docker";

import { Temporal } from "@otterdeploy/shared/temporal";
import { setTimeout as sleep } from "node:timers/promises";

import type { ReadinessPlan } from "../runtime/readiness";
import type { SwarmServiceSpec } from "./service";

import { probeEdgePort } from "../runtime/edge-probe";
import {
  assessReadiness,
  READINESS_START,
  READY_MAX_RESTARTS,
  READY_POLL_MS,
} from "../runtime/readiness";
import { failedTasks, hasEnded, recentTaskFailure } from "./task-status";

/** How long a `rollback=previous` may take before we stop waiting on it. */
const ROLLBACK_WAIT_MS = 120_000;

/** The update being watched. */
export interface WatchedUpdate {
  docker: Docker;
  serviceId: string;
  spec: Pick<SwarmServiceSpec, "serviceName" | "replicas" | "forceUpdateCounter">;
  signal?: AbortSignal;
}

export type SwarmUpdateOutcome =
  | { kind: "updating" }
  /** Changed by someone else since, or the caller let go. */
  | { kind: "left" }
  /** Swarm keeps starting it and it keeps failing. */
  | { kind: "failing"; message: string | null }
  | { kind: "completed" }
  | { kind: "rolled-back"; message: string | null }
  | { kind: "paused"; message: string | null };

/** Map swarm's `UpdateStatus` to what it means for the deploy. Absent status
 *  is "updating": swarm clears it when the spec changes and sets it again once
 *  its updater picks the service up. */
export function swarmUpdateOutcome(
  status: { State?: string; Message?: string } | undefined,
): SwarmUpdateOutcome {
  const message = status?.Message?.trim() || null;
  switch (status?.State) {
    case "completed":
      return { kind: "completed" };
    case "rollback_completed":
      return { kind: "rolled-back", message };
    case "paused":
    case "rollback_paused":
      return { kind: "paused", message };
    default:
      return { kind: "updating" };
  }
}

function now(): number {
  return Temporal.Now.instant().epochMilliseconds;
}

/** Does the service still carry the spec this update wrote? The force-update
 *  counter goes up with every rollout; the replica count catches a scale. */
function isStillOurs(live: ServiceSpec | undefined, spec: WatchedUpdate["spec"]): boolean {
  return (
    (live?.TaskTemplate?.ForceUpdate ?? 0) === spec.forceUpdateCounter &&
    live?.Mode?.Replicated?.Replicas === spec.replicas
  );
}

/** The watched service as it is now: its live state, or "left" (see above). */
async function look(update: WatchedUpdate) {
  if (update.signal?.aborted) return "left" as const;
  const inspected = await update.docker.services.getService(update.serviceId).inspect();
  if (inspected.isErr()) return null;
  const service = inspected.value;
  // Swarm putting the previous spec back by itself is this update's own end.
  const rollingBack = service.UpdateStatus?.State?.startsWith("rollback") ?? false;
  return rollingBack || isStillOurs(service.Spec, update.spec) ? service : ("left" as const);
}

/** Nothing for swarm's updater to replace (a start from zero replicas, or the
 *  spec that already runs): it never sets an `UpdateStatus` then, so the tasks
 *  themselves say when the service is up, or that it cannot start. */
async function withoutUpdater(update: WatchedUpdate): Promise<SwarmUpdateOutcome> {
  const { serviceName, replicas, forceUpdateCounter } = update.spec;
  const listed = await update.docker.tasks.list({ filters: { service: [serviceName] } });
  if (listed.isErr()) return { kind: "updating" };
  const tasks = listed.value.filter((t) => (t.Spec?.ForceUpdate ?? 0) === forceUpdateCounter);
  if (tasks.filter((t) => t.Status?.State === "running").length >= replicas) {
    return { kind: "completed" };
  }
  return failedTasks(tasks) >= READY_MAX_RESTARTS
    ? { kind: "failing", message: recentTaskFailure(tasks) }
    : { kind: "updating" };
}

/** Wait for swarm's own verdict on the update, up to `timeoutMs`. */
export async function awaitSwarmUpdate(
  update: WatchedUpdate,
  timeoutMs: number,
): Promise<SwarmUpdateOutcome> {
  const deadline = now() + timeoutMs;
  for (;;) {
    const seen = await look(update);
    if (seen === "left") return { kind: "left" };
    const outcome =
      seen && !seen.UpdateStatus?.State
        ? await withoutUpdater(update)
        : swarmUpdateOutcome(seen?.UpdateStatus);
    if (outcome.kind !== "updating" || now() >= deadline) return outcome;
    await sleep(READY_POLL_MS);
  }
}

/** Wait until no container of a service scaled to zero is left. False when
 *  some still are at `timeoutMs`, or the wait was left early. */
export async function awaitSwarmGone(update: WatchedUpdate, timeoutMs: number): Promise<boolean> {
  const deadline = now() + timeoutMs;
  for (;;) {
    if ((await look(update)) === "left") return false;
    const listed = await update.docker.tasks.list({
      filters: { service: [update.spec.serviceName] },
    });
    if (listed.isOk() && listed.value.every(hasEnded)) return true;
    if (now() >= deadline) return false;
    await sleep(READY_POLL_MS);
  }
}

/** Ask swarm to put the previous spec back, and wait (bounded) until it has.
 *  "left" when the service is no longer what this update made of it: the
 *  previous spec is then not ours to restore. */
export async function rollBackSwarmService(
  update: WatchedUpdate,
): Promise<"restored" | "failed" | "left"> {
  const service = update.docker.services.getService(update.serviceId);
  const seen = await look(update);
  if (seen === "left") return "left";
  const version = seen?.Version?.Index;
  const spec = seen?.Spec;
  if (version === undefined || !spec) return "failed";
  // With `rollback=previous` the engine ignores the body and restores
  // PreviousSpec; the body still has to be a valid spec.
  const rolled = await service.update({
    version,
    Name: spec.Name,
    Labels: spec.Labels,
    TaskTemplate: spec.TaskTemplate,
    Mode: spec.Mode,
    UpdateConfig: spec.UpdateConfig,
    RollbackConfig: spec.RollbackConfig,
    EndpointSpec: spec.EndpointSpec,
    rollback: "previous",
  });
  // Changed between the look and the write: swarm refuses the older version.
  if (rolled.isErr()) return (await look(update)) === "left" ? "left" : "failed";
  return (await awaitRollback(update)) ? "restored" : "failed";
}

async function awaitRollback(update: WatchedUpdate): Promise<boolean> {
  const deadline = now() + ROLLBACK_WAIT_MS;
  for (;;) {
    const inspected = await update.docker.services.getService(update.serviceId).inspect();
    const outcome = swarmUpdateOutcome(inspected.isOk() ? inspected.value.UpdateStatus : undefined);
    if (outcome.kind === "rolled-back" || outcome.kind === "completed") return true;
    if (outcome.kind === "paused" || now() >= deadline) return false;
    await sleep(READY_POLL_MS);
  }
}

/** After swarm's cutover: does the edge reach the service on its port, and
 *  keep reaching it for the hold? Null when ready, else the reason, or "left". */
export async function awaitSwarmPort(
  update: WatchedUpdate,
  plan: ReadinessPlan,
): Promise<{ failed: string } | "left" | null> {
  if (plan.port === null) return null;
  const started = now();
  let track = READINESS_START;
  for (;;) {
    if ((await look(update)) === "left") return "left";
    const port = await probeEdgePort(update.docker, update.spec.serviceName, plan.port);
    const verdict = assessReadiness(
      plan,
      {
        elapsedMs: now() - started,
        state: "running",
        exitCode: null,
        restartCount: 0,
        oomKilled: false,
        health: null,
        healthOutput: null,
        port,
      },
      track,
    );
    if (verdict.kind === "ready") return null;
    if (verdict.kind === "failed") return { failed: verdict.reason };
    track = verdict.track;
    await sleep(READY_POLL_MS);
  }
}
