import { Docker } from "@otterdeploy/docker";
import { Result } from "better-result";
import * as z from "zod";

import { PrivateAccessError, UnsafeTargetError } from "./netbird-services";

const ports = z.array(z.unknown()).nullish();
const liveService = z.object({
  ID: z.string().min(1),
  Spec: z.object({
    Name: z.string(),
    Labels: z.record(z.string(), z.string()),
    TaskTemplate: z.object({ Networks: z.array(z.object({ Target: z.string() })).nullish() }),
    EndpointSpec: z.object({ Ports: ports }).nullish(),
  }),
  Endpoint: z.object({ Ports: ports }).nullish(),
  UpdateStatus: z.object({ State: z.string() }).nullish(),
});

export interface RuntimeTarget {
  resourceId: string;
  host: string;
  network: string;
}
export function checkSwarmService(raw: unknown, target: RuntimeTarget, networkId: string) {
  const parsed = liveService.safeParse(raw);
  if (!parsed.success) throw new PrivateAccessError("Waiting for the managed Swarm service.");
  const { Spec, Endpoint, UpdateStatus, ID } = parsed.data;
  if (
    Spec.Name !== target.host ||
    Spec.Labels["otterdeploy.resource.id"] !== target.resourceId ||
    Spec.Labels["otterdeploy.managed"] !== "true" ||
    !Spec.TaskTemplate.Networks?.some((n) => n.Target === networkId || n.Target === target.network)
  ) {
    throw new UnsafeTargetError(
      "The live Swarm service or network does not match the approved target.",
    );
  }
  if (Spec.EndpointSpec?.Ports?.length || Endpoint?.Ports?.length)
    throw new UnsafeTargetError("Remove published Swarm ports before using NetBird HTTPS.");
  if (UpdateStatus && UpdateStatus.State !== "completed")
    throw new PrivateAccessError("Waiting for a successful Swarm rollout.");
  return ID;
}

export function swarmOverlayId(
  networks: { Name: string; Id: string; Driver: string; Ingress?: boolean }[],
  name: string,
) {
  const matches = networks.filter((n) => n.Name === name);
  const overlay = matches[0];
  if (
    matches.length !== 1 ||
    !overlay?.Id ||
    overlay.Driver !== "overlay" ||
    overlay.Ingress ||
    name === "ingress"
  )
    throw new UnsafeTargetError("Expected one non-ingress Swarm overlay named " + name + ".");
  return overlay.Id;
}

// A service spec can already name the intended overlay while old tasks are
// still serving traffic. Verify every running replica against Docker's network ID.
const attachments = z.array(z.object({ Network: z.object({ ID: z.string().min(1) }) }));

export function checkSwarmTasks(
  tasks: { ServiceID?: string; Status?: { State?: string }; NetworksAttachments?: unknown }[],
  serviceId: string,
  networkId: string,
) {
  const running = tasks.filter(
    (task) => task.ServiceID === serviceId && task.Status?.State === "running",
  );
  if (!running.length) throw new PrivateAccessError("Waiting for a running Swarm task.");
  for (const task of running) {
    const parsed = attachments.safeParse(task.NetworksAttachments);
    if (!parsed.success || !parsed.data.some((a) => a.Network.ID === networkId))
      throw new UnsafeTargetError("A running Swarm task is missing the approved NetBird overlay.");
  }
}

export async function verifyRuntime(target: RuntimeTarget) {
  const docker = Docker.fromEnv();
  const result = await Result.tryPromise({
    try: async () => {
      const [service, networks] = await Promise.all([
        docker.services.getService(target.host).inspect(),
        docker.networks.list(),
      ]);
      if (networks.isErr() || service.isErr())
        throw new PrivateAccessError("Waiting for the Swarm service and approved network.");
      const networkId = swarmOverlayId(networks.value, target.network);
      const serviceId = checkSwarmService(service.value, target, networkId);
      const tasks = await docker.tasks.list({
        filters: { service: [serviceId], "desired-state": ["running"] },
      });
      if (tasks.isErr()) throw new PrivateAccessError("Could not verify the running Swarm tasks.");
      checkSwarmTasks(tasks.value, serviceId, networkId);
    },
    catch: (cause) => cause,
  });
  docker.destroy();
  if (result.isErr()) throw result.error;
}
