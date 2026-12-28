/**
 * The end of a swarm service update: swarm's own verdict, then the edge port
 * probe for a service without a healthcheck (see update-watch.ts), turned into
 * the runtime status the deploy reports. Split out of service.ts (line cap).
 */
import type { Docker } from "@otterdeploy/docker";

import type { SwarmServiceRuntime, SwarmServiceSpec } from "./service";

import { readinessPlan, readinessPort } from "../runtime/readiness";
import { inspectSwarmService } from "./internals";
import { pullingImage, recentTaskFailure } from "./task-status";
import {
  awaitSwarmGone,
  awaitSwarmPort,
  awaitSwarmUpdate,
  rollBackSwarmService,
  type WatchedUpdate,
} from "./update-watch";

/** How long a scale to zero waits for the containers to stop: swarm kills one
 *  that ignores its stop signal, so only an unreachable node takes longer. */
const STOP_WAIT_MS = 90_000;

async function failureReason(docker: Docker, serviceName: string, fallback: string | null) {
  const tasks = await docker.tasks.list({ filters: { service: [serviceName] } });
  const fromTask = tasks.isOk() ? recentTaskFailure(tasks.value) : null;
  return fromTask ?? fallback ?? "its task failed";
}

async function failed(
  docker: Docker,
  spec: SwarmServiceSpec,
  networkName: string,
  reason: string,
  rolledBack: boolean,
): Promise<SwarmServiceRuntime> {
  const runtime = await inspectSwarmService(docker, spec.serviceName, networkName);
  return {
    serviceId: runtime?.serviceId ?? null,
    serviceName: spec.serviceName,
    networkName,
    status: "error",
    health: runtime?.health ?? null,
    errorMessage: rolledBack
      ? `new version ${reason}; the previous version keeps serving`
      : `new version ${reason}`,
    rolledBack,
  };
}

/** Why an update that never finished did not: a new task still pulling its
 *  image says so (a node that cannot reach the registry hangs the pull with no
 *  error at all); anything else is the bare timeout. */
async function notReadyReason(docker: Docker, serviceName: string, timeoutMs: number) {
  const bare = `never became ready within ${Math.round(timeoutMs / 1000)}s`;
  const tasks = await docker.tasks.list({ filters: { service: [serviceName] } });
  const image = tasks.isOk() ? pullingImage(tasks.value) : null;
  return image
    ? `${bare}: its image ${image} was still pulling (check that its node can reach the image's registry)`
    : bare;
}

/** What runs, for a rollout nobody waits for any more, or one someone else
 *  changed: neither a success nor a failure of it. */
async function leftAsIs(
  docker: Docker,
  spec: SwarmServiceSpec,
  serviceId: string,
  networkName: string,
): Promise<SwarmServiceRuntime> {
  const inspected = await docker.services.getService(serviceId).inspect();
  const desired = inspected.isOk() ? inspected.value.Spec?.Mode?.Replicated?.Replicas : undefined;
  const live = await inspectSwarmService(docker, spec.serviceName, networkName);
  if (live && desired !== 0) return { ...live, undecided: true };
  return { ...stopped(spec, serviceId, networkName), undecided: true };
}

function stopped(
  spec: SwarmServiceSpec,
  serviceId: string,
  networkName: string,
): SwarmServiceRuntime {
  const { serviceName } = spec;
  return { serviceId, serviceName, networkName, status: "stopped", health: null };
}

/** The update did not work out, and swarm has not put anything back itself. */
async function giveUp(
  update: WatchedUpdate,
  spec: SwarmServiceSpec,
  networkName: string,
  outcome: { reason: string; wasServing: boolean },
): Promise<SwarmServiceRuntime> {
  // Started from zero: the previous spec serves nothing, and going back to it
  // would stop a service its operator just started.
  const undone = outcome.wasServing ? await rollBackSwarmService(update) : "failed";
  if (undone === "left") return leftAsIs(update.docker, spec, update.serviceId, networkName);
  return failed(update.docker, spec, networkName, outcome.reason, undone === "restored");
}

/** Wait for the update to really end and report it (never "running" for a
 *  version swarm rolled back, or one nothing can reach). */
export async function settleSwarmUpdate(
  docker: Docker,
  spec: SwarmServiceSpec,
  target: { serviceId: string; networkName: string; wasServing: boolean; signal?: AbortSignal },
): Promise<SwarmServiceRuntime> {
  const { serviceId, networkName, wasServing } = target;
  const update: WatchedUpdate = { docker, serviceId, spec, signal: target.signal };
  if (spec.replicas === 0) {
    // Zero of zero is the end state. Swarm runs no update for it, so there is
    // no verdict to wait for, only the containers to stop.
    const gone = await awaitSwarmGone(update, STOP_WAIT_MS);
    return gone
      ? stopped(spec, serviceId, networkName)
      : leftAsIs(docker, spec, serviceId, networkName);
  }
  const plan = readinessPlan({
    healthcheck: spec.healthcheck ?? null,
    port: readinessPort(spec.ports),
  });
  const outcome = await awaitSwarmUpdate(update, plan.timeoutMs + plan.holdMs);
  if (outcome.kind === "left") return leftAsIs(docker, spec, serviceId, networkName);
  if (outcome.kind === "rolled-back") {
    const why = await failureReason(docker, spec.serviceName, outcome.message);
    return failed(docker, spec, networkName, `failed and swarm rolled it back: ${why}`, true);
  }
  if (outcome.kind === "paused") {
    const why = await failureReason(docker, spec.serviceName, outcome.message);
    return failed(docker, spec, networkName, `failed and the rollout is paused: ${why}`, false);
  }
  if (outcome.kind === "failing") {
    const reason = `keeps failing to start: ${outcome.message ?? "its task failed"}`;
    return giveUp(update, spec, networkName, { reason, wasServing });
  }
  if (outcome.kind === "updating") {
    const reason = await notReadyReason(docker, spec.serviceName, plan.timeoutMs);
    return giveUp(update, spec, networkName, { reason, wasServing });
  }
  const port = spec.healthcheck ? null : await awaitSwarmPort(update, plan);
  if (port === "left") return leftAsIs(docker, spec, serviceId, networkName);
  if (port) return giveUp(update, spec, networkName, { reason: port.failed, wasServing });
  const runtime = await inspectSwarmService(docker, spec.serviceName, networkName);
  return runtime ?? failed(docker, spec, networkName, "disappeared after the update", false);
}
