/**
 * Live swarm-task state for every service in a project. Drives the per-node
 * REPLICAS tray in the graph. Recomputed on every read. There's no caching
 * here; the frontend polls when it wants fresh state.
 *
 * Implementation:
 *   1. Load service rows (resourceId + serviceName + environment) from the
 *      DB, and scope each name the way the deploy path named it.
 *   2. Resolve those names to swarm service IDs, then ask for every task across
 *      them (one filtered call).
 *   3. Group by service ID, map back to resourceId, collapse docker task
 *      states into the running/building/error bucket the graph cares about.
 */
import type { ComposeServiceSummary } from "@otterdeploy/shared/compose";
import type { ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { composeResource, resource, serviceResource } from "@otterdeploy/db/schema/project";
import { Docker } from "@otterdeploy/docker";
import { Result } from "better-result";
import { eq } from "drizzle-orm";

import type { ProjectRef } from "../scopes";

import { createRequestDockerClient } from "../../lib/docker-client";
import { resolveRuntimeScopesForProject } from "../../lib/environment/runtime-scope";
import { runtimeServiceName } from "../../lib/environment/scoping";
import { isSwarmRuntime } from "../../runtime";
import { composeSwarmServiceName } from "../../stack/compose";
import { ProjectNotFoundError } from "./errors";
import { getProjectInOrg } from "./queries";
import {
  collapseInstanceState,
  listResourceInstances,
  type ResourceInstance,
} from "./resource-instances";
import { groupSwarmTasks, type TaskOwner } from "./service-tasks-swarm";

export interface ServiceTaskInfo {
  id: string;
  slot: number | null;
  label: string;
  /** For a compose stack: the sub-service (compose key) this task belongs to,
   *  so the group node can roll status up per service. `null` for a plain
   *  single-service resource (the whole resource is one service). */
  service: string | null;
  state: "running" | "building" | "error";
  rawState: string | null;
  desiredState: string | null;
  nodeId: string | null;
  message: string | null;
  error: string | null;
  containerId: string | null;
  exitCode: number | null;
  timestamp: string | null;
  /** Runtime-agnostic restart contribution: plain Docker: the container's own
   *  `RestartCount`; swarm: 1 for a retired task (each retry is a fresh task).
   *  The client sums this per service for the ↻ badge. */
  restarts: number;
}

export interface ServiceTasks {
  resourceId: ResourceId;
  tasks: ServiceTaskInfo[];
}

// Build the swarm-service-name → owner index. Plain services map their swarm
// name straight to the resource; compose stacks fan out to `${stack}-${svc}`
// names that map back to the stack resource AND the compose sub-service key.
function buildSwarmNameToOwner(
  services: { resourceId: ResourceId; serviceName: string }[],
  composes: { resourceId: ResourceId; stackName: string; services: ComposeServiceSummary[] }[],
): Map<string, TaskOwner> {
  // Compose fan-out names, resolved first so the child-row registration below
  // can tag its tasks with the compose sub-service key. The child's resource
  // NAME can differ from the compose key (pickResourceName suffixes on
  // collision, e.g. stack "excalidraw" + service "excalidraw" → child
  // "excalidraw-service"), so the sub-service key must ride the task itself or
  // per-service stack rollups can never match tasks back to the file's entry.
  const composeKeyBySwarmName = new Map<string, string>();
  for (const c of composes) {
    for (const sub of c.services) {
      composeKeyBySwarmName.set(composeSwarmServiceName(c.stackName, sub.name), sub.name);
    }
  }
  const swarmNameToOwner = new Map<string, TaskOwner>();
  for (const s of services) {
    swarmNameToOwner.set(s.serviceName, {
      resourceId: s.resourceId,
      service: composeKeyBySwarmName.get(s.serviceName) ?? null,
    });
  }
  for (const c of composes) {
    for (const sub of c.services) {
      const swarmName = composeSwarmServiceName(c.stackName, sub.name);
      // A compose service is now a REAL child service_resource (registered in
      // the `services` loop above under its OWN resourceId). Its swarm name is
      // identical to this fan-out key, so setting it here would clobber the
      // child owner, filing the child's live tasks under the STACK id and
      // leaving the child with zero tasks (which renders as a false "offline"
      // even while it's running). Only claim the swarm name for the stack when
      // no child row already owns it (orphan swarm service, no dedicated row).
      if (!swarmNameToOwner.has(swarmName)) {
        swarmNameToOwner.set(swarmName, { resourceId: c.resourceId, service: sub.name });
      }
    }
  }
  return swarmNameToOwner;
}

// Map a plain-docker container instance onto the graph's ServiceTaskInfo shape.
function instanceToServiceTaskInfo(
  instance: ResourceInstance,
  owner: TaskOwner,
  serviceName: string,
): ServiceTaskInfo {
  const labelBase = owner.service ?? serviceName;
  return {
    id: instance.id,
    slot: instance.slot,
    label: instance.slot != null ? `${labelBase}.${instance.slot}` : labelBase,
    service: owner.service,
    state: collapseInstanceState(instance.state),
    rawState: instance.state,
    desiredState: instance.desiredState,
    nodeId: instance.nodeId,
    message: instance.message,
    error: instance.err,
    containerId: instance.containerId,
    exitCode: instance.exitCode,
    timestamp: instance.updatedAt,
    // Plain Docker restarts the SAME container in place, so its own RestartCount
    // is the exact restart tally.
    restarts: instance.restartCount ?? 0,
  };
}

// Plain Docker (default runtime): no swarm tasks, so enumerate each service's
// container(s) by name. Compose sub-services are swarm-only, so under this
// runtime they simply resolve to zero containers (node renders "offline").
async function groupDockerContainers(
  docker: Docker,
  swarmNameToOwner: Map<string, TaskOwner>,
  grouped: Map<ResourceId, ServiceTaskInfo[]>,
): Promise<void> {
  for (const [serviceName, owner] of swarmNameToOwner) {
    const res = await listResourceInstances(docker, serviceName);
    if (res.isErr()) continue;
    for (const instance of res.value) {
      grouped.get(owner.resourceId)?.push(instanceToServiceTaskInfo(instance, owner, serviceName));
    }
  }
}

export async function listProjectServiceTasks(
  input: ProjectRef,
): Promise<Result<ServiceTasks[], ProjectNotFoundError>> {
  const project = await getProjectInOrg({
    projectId: input.projectId,
    organizationId: input.organizationId,
  });
  if (!project) {
    return Result.err(new ProjectNotFoundError({ projectId: input.projectId }));
  }

  // The environment rides along because `serviceResource.serviceName` is the
  // BASE name: two environments' services deliberately share it, and the swarm
  // knows them by their scoped names. Keying the owner index on the base would
  // both miss every non-main service's tasks and, with two of them, file one
  // environment's tasks under the other's resource.
  const [scopeOf, services] = await Promise.all([
    resolveRuntimeScopesForProject(input.projectId),
    db
      .select({
        resourceId: resource.id,
        serviceName: serviceResource.serviceName,
        environmentId: resource.environmentId,
      })
      .from(resource)
      .innerJoin(serviceResource, eq(serviceResource.resourceId, resource.id))
      .where(eq(resource.projectId, input.projectId)),
  ]);
  const scopedServices = services.map((s) => ({
    resourceId: s.resourceId,
    serviceName: runtimeServiceName(s.serviceName, scopeOf(s.environmentId)),
  }));

  // Compose stacks fan out to N swarm services (`${stack}-${svc}`), each
  // labelled with the stack's resourceId. We resolve every sub-service's swarm
  // name up front so its tasks map back to the stack AND to the sub-service the
  // group node rolls status up per: that's what makes "which service is up?"
  // answerable instead of one pill for the whole stack.
  const composes = await db
    .select({
      resourceId: resource.id,
      stackName: composeResource.stackName,
      services: composeResource.services,
    })
    .from(resource)
    .innerJoin(composeResource, eq(composeResource.resourceId, resource.id))
    .where(eq(resource.projectId, input.projectId));

  // swarmName -> { resourceId, service }. `service` is the compose sub-service
  // key (null for plain single-service resources).
  const swarmNameToOwner = buildSwarmNameToOwner(scopedServices, composes);

  // Every resource that should appear in the result, even with zero tasks, so
  // the graph can render a node/group as "offline" rather than omit it.
  const resourceIds = [
    ...new Set<ResourceId>([
      ...services.map((s) => s.resourceId),
      ...composes.map((c) => c.resourceId),
    ]),
  ];
  if (resourceIds.length === 0) return Result.ok([]);

  // Runtime-aware live state. A missing/unreachable backend surfaces as an
  // empty result rather than failing the whole graph load. The UI keeps
  // rendering nodes without live state.
  const docker = createRequestDockerClient();
  const grouped = new Map<ResourceId, ServiceTaskInfo[]>();
  for (const resourceId of resourceIds) grouped.set(resourceId, []);

  try {
    if (isSwarmRuntime()) {
      await groupSwarmTasks(docker, swarmNameToOwner, grouped);
    } else {
      await groupDockerContainers(docker, swarmNameToOwner, grouped);
    }
  } finally {
    docker.destroy();
  }

  return Result.ok(
    resourceIds.map((resourceId) => ({
      resourceId,
      tasks: grouped.get(resourceId) ?? [],
    })),
  );
}
