/**
 * Live state for a project's services under the swarm runtime: which tasks the
 * swarm holds for them, filed under the resource that owns each one. The
 * plain-Docker twin and the project query itself live in ./service-tasks.
 */
import type { Service, Task } from "@otterdeploy/docker";
import type { ResourceId } from "@otterdeploy/shared/id";
import type { Result } from "better-result";

import { log } from "evlog";

import type { ServiceTaskInfo } from "./service-tasks";

import { collapseInstanceState } from "./resource-instances";

export interface TaskOwner {
  resourceId: ResourceId;
  service: string | null;
}

/** The two reads this needs from the daemon, so a test can answer them. */
export interface SwarmReader {
  services: { list(): Promise<Result<Pick<Service, "ID" | "Spec">[], Error>> };
  tasks: { list(options: { filters: { service: string[] } }): Promise<Result<Task[], Error>> };
}

interface TaskStatusFields {
  state: string | undefined;
  rawState: string | null;
  message: string | null;
  error: string | null;
  containerId: string | null;
  exitCode: number | null;
  timestamp: string | null;
}

interface DockerTaskStatus {
  State?: string;
  Message?: string;
  Err?: string;
  Timestamp?: string;
  ContainerStatus?: { ContainerID?: string; ExitCode?: number };
}

// Normalize a docker task's `Status` block, mapping every missing field to null.
function readTaskStatus(task: Task): TaskStatusFields {
  const status: DockerTaskStatus = task.Status ?? {};
  const container = status.ContainerStatus ?? {};
  const exitCode = container.ExitCode;
  return {
    state: status.State,
    rawState: status.State ?? null,
    message: status.Message ?? null,
    error: status.Err ?? null,
    containerId: container.ContainerID ?? null,
    exitCode: typeof exitCode === "number" ? exitCode : null,
    timestamp: status.Timestamp ?? null,
  };
}

// Map one docker task onto the graph's ServiceTaskInfo shape.
function buildTaskInfo(task: Task, owner: TaskOwner, serviceName: string): ServiceTaskInfo {
  const status = readTaskStatus(task);
  const slot = task.Slot ?? null;
  const nodeId = task.NodeID ?? null;
  const desiredState = task.DesiredState ?? null;
  // For a compose sub-service, label by the compose key (not the namespaced
  // swarm name) so the group's per-service rows read cleanly.
  const labelBase = owner.service ?? serviceName;
  return {
    id: task.ID ?? "",
    slot,
    label: slot != null ? `${labelBase}.${slot}` : labelBase,
    service: owner.service,
    state: collapseInstanceState(status.state),
    rawState: status.rawState,
    desiredState,
    nodeId,
    message: status.message,
    error: status.error,
    containerId: status.containerId,
    exitCode: status.exitCode,
    timestamp: status.timestamp,
    // Swarm doesn't restart a task in place. Each retry is a fresh task and the
    // old one is retired ("shutdown"). So one retired task ≈ one restart.
    restarts: desiredState === "shutdown" ? 1 : 0,
  };
}

// Swarm: resolve the services first, then fetch their tasks in one filtered
// call. Both steps are load-bearing:
//
//   - A task carries its service's ID and nothing else. `Spec.Name` and a
//     `com.docker.swarm.service.name` label exist on the service and on the
//     container, never on the task, so tasks can only be joined by ID.
//   - The daemon answers a `service` filter naming ONE unknown service with a
//     404 for the whole call. A stack being created or a service somebody
//     removed would blank every other service in the project.
export async function groupSwarmTasks(
  docker: SwarmReader,
  swarmNameToOwner: ReadonlyMap<string, TaskOwner>,
  grouped: Map<ResourceId, ServiceTaskInfo[]>,
): Promise<void> {
  if (swarmNameToOwner.size === 0) return;
  const services = await docker.services.list();
  if (services.isErr()) {
    logUnreadable("services.list", services.error);
    return;
  }
  const byServiceId = new Map<string, { serviceName: string; owner: TaskOwner }>();
  for (const service of services.value) {
    const serviceName = service.Spec?.Name;
    const owner = serviceName ? swarmNameToOwner.get(serviceName) : undefined;
    if (service.ID && serviceName && owner) byServiceId.set(service.ID, { serviceName, owner });
  }
  // An empty filter would list every task in the swarm.
  if (byServiceId.size === 0) return;

  const tasks = await docker.tasks.list({ filters: { service: [...byServiceId.keys()] } });
  if (tasks.isErr()) {
    logUnreadable("tasks.list", tasks.error);
    return;
  }
  for (const task of tasks.value) {
    const match = task.ServiceID ? byServiceId.get(task.ServiceID) : undefined;
    if (!match) continue;
    grouped.get(match.owner.resourceId)?.push(buildTaskInfo(task, match.owner, match.serviceName));
  }
}

// The graph still renders without live state, but every node then reads
// "offline", so the reason has to be findable somewhere.
function logUnreadable(call: string, error: Error): void {
  log.warn({ serviceTasks: { event: "live-state-unreadable", call }, error: error.message });
}
