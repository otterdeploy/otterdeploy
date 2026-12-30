import type { Docker } from "@otterdeploy/docker";

import { canonicalId, type ProjectId } from "@otterdeploy/shared/id";
import { withTimeout } from "@otterdeploy/shared/promise";
import { Result } from "better-result";

import type { OrgRef } from "../scopes";

import { createRequestDockerClient } from "../../lib/docker-client";
import { isSwarmRuntime } from "../../runtime";
import { listServiceResourceRefsByOrg } from "./queries";

/** Share a runtime read across page refreshes for three seconds. Evict
 * failures immediately so the next refresh can retry. */
const RUNNING_COUNT_TTL_MS = 3_000;
const runningCountCache = new Map<
  string,
  { expires: number; value: Promise<Map<ProjectId, number> | null> }
>();

export function countRunningServicesByProject(
  organizationId: OrgRef["organizationId"],
): Promise<Map<ProjectId, number> | null> {
  const now = performance.now();
  const hit = runningCountCache.get(organizationId);
  if (hit && hit.expires > now) return hit.value;

  const value = countRunningServicesUncached(organizationId);
  runningCountCache.set(organizationId, { expires: now + RUNNING_COUNT_TTL_MS, value });
  // A slow read can time out after the next refresh has already succeeded.
  const evict = () => {
    if (runningCountCache.get(organizationId)?.value === value)
      runningCountCache.delete(organizationId);
  };
  value.then((counts) => {
    if (counts === null) evict();
  }, evict);
  return value;
}

const MANAGED = { label: ["otterdeploy.managed=true"] };
const RESOURCE_ID = "otterdeploy.resource.id";

/** A manager's container list only covers its own node. Request the running
 * task totals for the whole swarm in one call, even on a drained manager. */
async function runningIds(docker: Docker, projects: ReadonlyMap<string, ProjectId>) {
  const running = new Set<string>();
  if (isSwarmRuntime()) {
    const list = await docker.services.list({ status: true, filters: MANAGED });
    if (list.isErr()) return null;
    for (const service of list.value) {
      const raw = service.Spec?.Labels?.[RESOURCE_ID];
      if (!raw) continue;
      const id = canonicalId(raw);
      if (!projects.has(id)) continue;
      const status = service.ServiceStatus;
      // An older daemon can ignore the status option. A missing count is unknown.
      if (status?.RunningTasks == null) return null;
      if (status.RunningTasks > 0 && status.DesiredTasks !== 0) running.add(id);
    }
  } else {
    const list = await docker.containers.list({ all: false, filters: MANAGED });
    if (list.isErr()) return null;
    for (const container of list.value) {
      const raw = container.Labels[RESOURCE_ID];
      if (raw) running.add(canonicalId(raw));
    }
  }
  return running;
}

async function countRunningServicesUncached(
  organizationId: OrgRef["organizationId"],
): Promise<Map<ProjectId, number> | null> {
  const refs = await listServiceResourceRefsByOrg(organizationId);
  if (refs.length === 0) return new Map();
  const projects = new Map<string, ProjectId>(refs.map((ref) => [ref.id, ref.projectId]));

  // The cards can still show configured totals if the runtime is unreachable.
  const read = await Result.tryPromise(async () => {
    const docker = createRequestDockerClient();
    try {
      return await withTimeout(runningIds(docker, projects), 5_000, "project service status");
    } finally {
      docker.destroy();
    }
  });
  if (read.isErr() || read.value === null) return null;

  const counts = new Map<ProjectId, number>();
  for (const id of read.value) {
    const projectId = projects.get(id);
    if (projectId !== undefined) counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
  }
  return counts;
}
