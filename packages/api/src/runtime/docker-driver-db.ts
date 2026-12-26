/**
 * Database provision-or-recreate path for the plain-Docker runtime driver
 * (see `./docker-driver.ts`). Stateful single-replica, so we always recreate
 * (stop-first), no risk of two processes holding the same volume. Shares the
 * container/network helpers in `./docker-driver-helpers`.
 */

import type { CreateContainerOptions, HostConfig } from "@otterdeploy/docker";

import { Docker, DockerNotFoundError } from "@otterdeploy/docker";
import { hasPrefix, ID_PREFIX } from "@otterdeploy/shared/id";

import type { DatabaseSpec, DatabaseStatus } from "./types";

import { createStackDeployLog, nullStackDeployLog } from "../lib/deploy-log";
import { getEngineAdapter, resolveDatabaseMount } from "../swarm/database-engines";
import {
  createAndStart,
  ensureBridgeNetwork,
  msToNs,
  otterLabels,
  pullImage,
  removeContainerByName,
} from "./docker-driver-helpers";
import { DATABASE_STOP_GRACE_S } from "./stop-policy";

export async function runDatabase(input: DatabaseSpec): Promise<DatabaseStatus> {
  const docker = Docker.fromEnv();
  const adapter = getEngineAdapter(input.engine);
  const networkName = await ensureBridgeNetwork(
    docker,
    input.projectSlug,
    input.networkScopeSuffix,
  );
  const image = input.image ?? adapter.defaultImage;
  const mount = resolveDatabaseMount(adapter, image);

  const userEnv = Object.entries(input.extraEnv ?? {})
    .filter(([k]) => !adapter.reservedEnvKeys.has(k))
    .map(([k, v]) => `${k}=${v}`);
  const identityEnv = adapter.buildEnv({
    username: input.username,
    password: input.password,
    databaseName: input.databaseName,
  });
  // buildCommand belongs in CMD (the image's entrypoint script runs it). The
  // plain-docker-correct slot, unlike swarm's ContainerSpec.Command.
  const cmd = adapter.buildCommand?.({ password: input.password, image });
  const labels = otterLabels(
    {
      resourceId: input.resourceId,
      projectSlug: input.projectSlug,
      deploymentId: input.deploymentId,
    },
    input.engine,
  );

  // Databases are NEVER host-published, matching the swarm driver: public
  // access is the Caddy layer4 `proxy_route` (edge listens on the engine
  // port and dials the container over the project bridge Caddy is attached
  // to). A host binding here would also collide with Caddy's own published
  // engine port. `input.public` only gates that route; the container spec is
  // identical either way, which is what makes the public toggle roll-free.
  const hostConfig: Partial<HostConfig> = {
    RestartPolicy: { Name: "on-failure", MaximumRetryCount: 5 },
    Mounts: [{ Type: "volume", Source: input.volumeName, Target: mount.target }],
  };

  const options: CreateContainerOptions = {
    name: input.serviceName,
    Image: image,
    Env: [...userEnv, ...identityEnv, ...mount.env],
    ...(cmd ? { Cmd: cmd } : {}),
    // A database stopped mid-checkpoint restarts into crash recovery; give its
    // shutdown the time it needs (stop-policy.ts). Also what the
    // docker daemon honours when the host itself shuts down.
    StopTimeout: DATABASE_STOP_GRACE_S,
    Labels: labels,
    // A container's UTS hostname is set via Linux `sethostname`, which caps the
    // whole string at 64 bytes. The internal FQDN alias can exceed that for long
    // branch/resource names (a preview DB hit 72 bytes), crashing runc with
    // "sethostname: invalid argument" so the container never starts. A UTS
    // hostname is conventionally a short single label anyway. Nothing resolves
    // it (in-cluster DNS uses the network aliases below, which keep the full
    // FQDN). Use the sanitized, ≤63-char service name unconditionally.
    Hostname: input.serviceName,
    Healthcheck: {
      Test: [
        "CMD-SHELL",
        adapter.buildHealthcheck({
          username: input.username,
          password: input.password,
          databaseName: input.databaseName,
        }),
      ],
      Interval: msToNs(5000),
      Timeout: msToNs(3000),
      Retries: 20,
    },
    HostConfig: hostConfig,
    NetworkingConfig: {
      EndpointsConfig: {
        [networkName]: { Aliases: [input.serviceName, input.hostnameAlias] },
      },
    },
  };

  const sharedNetworks = await previewAttachments(docker, input.serviceName, input.projectSlug);
  await removeContainerByName(docker, input.serviceName, DATABASE_STOP_GRACE_S);
  // Mirror pull progress into the deployment's log channel. A multi-minute
  // image download otherwise looks like a hung deploy (container missing, no
  // output anywhere), and recent log lines keep the zero-task stale check
  // from flipping a slow pull to "failed".
  // `DatabaseSpec.deploymentId` is a plain string; recover the brand with a
  // real prefix check instead of a cast.
  const deployLog =
    input.deploymentId && hasPrefix(input.deploymentId, ID_PREFIX.deployment)
      ? createStackDeployLog(input.deploymentId)
      : nullStackDeployLog;
  try {
    await pullImage(docker, options.Image, (line) => deployLog.line(line));
  } finally {
    await deployLog.close();
  }
  const status = await createAndStart(docker, options, input.serviceName, networkName);
  for (const [name, aliases] of sharedNetworks) {
    if (name === networkName) continue;
    const connected = await docker.networks
      .getNetwork(name)
      .connect({ Container: input.serviceName, EndpointConfig: { Aliases: aliases } });
    if (connected.isErr()) throw connected.error;
  }
  docker.destroy();
  return {
    serviceId: status.serviceId,
    serviceName: input.serviceName,
    volumeName: input.volumeName,
    networkName,
    status: status.status,
    health: status.health,
    wasCreated: true,
  };
}

/** A DB recreate retains the explicit preview grants already on that DB. */
async function previewAttachments(
  docker: Docker,
  name: string,
  projectSlug: string,
): Promise<Array<[string, string[]]>> {
  const old = await docker.containers.inspect(name);
  if (old.isErr()) {
    if (old.error instanceof DockerNotFoundError) return [];
    throw old.error;
  }
  return Object.entries(old.value.NetworkSettings?.Networks ?? {}).flatMap(([network, endpoint]) =>
    network.startsWith(`otterdeploy-${projectSlug}.preview-`)
      ? [[network, endpoint.Aliases ?? []]]
      : [],
  );
}
