/**
 * Pin a running service to the node it is already on, without restarting it.
 *
 * Swarm does not replace a task when the placement constraint is the only
 * thing that changed and the task's node satisfies the new one. So the live
 * spec is sent back with just its `Placement` changed. The normal roll path
 * rebuilds the spec and bumps `ForceUpdate`, which restarts the engine for
 * nothing.
 */

import { Docker } from "@otterdeploy/docker";
import { Result } from "better-result";

import { placementFor } from "./placement";

/** True when the service's one running task was on `nodeId` and it is now
 *  pinned there. False when it runs anywhere else, or not at all: nothing was
 *  changed. */
export async function pinServiceInPlace(input: {
  serviceName: string;
  nodeId: string;
}): Promise<Result<boolean, Error>> {
  const placement = placementFor(input.nodeId);
  if (!placement) return Result.ok(false);
  const docker = Docker.fromEnv();
  try {
    return await Result.gen(async function* () {
      const tasks = yield* await docker.tasks.list({
        filters: { service: [input.serviceName], "desired-state": ["running"] },
      });
      const live = tasks.filter((task) => task.Status?.State === "running");
      if (live.length !== 1 || live[0]?.NodeID !== input.nodeId) return Result.ok(false);

      const handle = docker.services.getService(input.serviceName);
      const service = yield* await handle.inspect();
      const version = service.Version?.Index;
      if (version === undefined || !service.Spec) {
        return Result.err(new Error(`Swarm service ${input.serviceName} has no spec to update`));
      }
      yield* await handle.update({
        ...service.Spec,
        version,
        TaskTemplate: { ...service.Spec.TaskTemplate, Placement: placement },
      });
      return Result.ok(true);
    });
  } finally {
    docker.destroy();
  }
}
