/**
 * Writing a new spec over a swarm service's current one. Split out of
 * service.ts (line cap).
 */
import type { Docker, ServiceSpec } from "@otterdeploy/docker";

import { createError } from "evlog";

import type { buildServiceSpec } from "./internals";

import { OutdatedSpecError, type RolloutControl } from "./rollout-control";

/** How often a write that lost to another one is tried again. */
const WRITE_ATTEMPTS = 5;

/**
 * Write `newSpec`. Returns whether the service was serving (desired replicas)
 * before.
 *
 * Swarm refuses an update based on a version that is no longer the latest, and
 * the version is read BEFORE asking whether the spec is still current. So a
 * newer rollout's write in between always wins: either the question sees its
 * saved config, or swarm refuses this one, which then asks again.
 *
 * An update that is still under way is taken back first. Swarm keeps ONE
 * previous spec, the one it returns to when an update fails. Writing over an
 * unfinished update would make that the version nobody has seen work, and a
 * second bad version would then take the good one down with it.
 */
export async function replaceSpec(
  docker: Docker,
  serviceId: string,
  newSpec: ReturnType<typeof buildServiceSpec>,
  control: RolloutControl,
): Promise<boolean> {
  const service = docker.services.getService(serviceId);
  for (let attempt = 1; ; attempt++) {
    const { version, spec, updating } = await currentState(service);
    if (await control.outdated?.()) throw new OutdatedSpecError(newSpec.Name);
    if (updating && (await takeBack(service, version, spec))) continue;
    // `authconfig` rides along on UPDATE too, not just create. A rolling
    // update pulls the image again on whichever node takes the new task, so
    // omitting it here would authenticate the first deploy and then fail every
    // one after it.
    const updated = await service.update({ version, ...newSpec });
    if (updated.isOk()) return spec.Mode?.Replicated?.Replicas !== 0;
    const raced = updated.error.message.includes("update out of sequence");
    if (!raced || attempt >= WRITE_ATTEMPTS) throw updated.error;
  }
}

type SwarmService = ReturnType<Docker["services"]["getService"]>;

async function currentState(service: SwarmService) {
  const inspected = await service.inspect();
  if (inspected.isErr()) throw inspected.error;
  const { Version, Spec, UpdateStatus } = inspected.value;
  if (Version?.Index === undefined) {
    throw createError({
      message: "Swarm service has no Version; cannot update",
      status: 500,
      why: "Docker Swarm did not return a Version index for the existing service",
    });
  }
  return {
    version: Version.Index,
    spec: Spec ?? {},
    updating: UpdateStatus?.State === "updating",
  };
}

/** Undo an unfinished update. False when it is still under way, because there
 *  was nothing to go back to: then it is written over. */
async function takeBack(
  service: SwarmService,
  version: number,
  spec: ServiceSpec,
): Promise<boolean> {
  // Whatever this answers, the next look says what the service is now: taken
  // back, or finished in the meantime.
  await service.update({ ...asUpdate(version, spec), rollback: "previous" });
  return !(await currentState(service)).updating;
}

/** With `rollback=previous` the engine ignores the body and restores the
 *  previous spec; the body still has to be a valid one. */
export function asUpdate(version: number, spec: ServiceSpec) {
  return {
    version,
    Name: spec.Name,
    Labels: spec.Labels,
    TaskTemplate: spec.TaskTemplate,
    Mode: spec.Mode,
    UpdateConfig: spec.UpdateConfig,
    RollbackConfig: spec.RollbackConfig,
    EndpointSpec: spec.EndpointSpec,
  };
}
