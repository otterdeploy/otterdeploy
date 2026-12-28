/**
 * Translates a stored `ServiceRecord` plus a resolved env map into the
 * provisioner-shaped `SwarmServiceSpec` consumed by `swarm/*`.
 */

import type { ContainerOptions } from "@otterdeploy/shared/container-options";
import type { ProjectId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { project } from "@otterdeploy/db/schema/project";
import { Result } from "better-result";
import { eq } from "drizzle-orm";

import { mayAdd } from "../../lib/capabilities";
import { deployLogOf } from "../../lib/deploy-log";
import {
  previewIdOf,
  runtimeServiceName,
  type ScopeLike,
  networkScopeSuffix,
} from "../../lib/environment/scoping";
import { isGrantableHostBind, withoutUngrantedHostBinds } from "../../lib/host-binds";
import { ensurePreviewDatabaseAccess } from "../../runtime/preview-network-access";
import { resolveComposeKeyAlias } from "../../stack/compose";
import { capabilityNotice } from "../../stack/compose/grants";
import { materializeServiceMounts, type SpecMount, type SwarmServiceSpec } from "../../swarm";
import { type ResolvedRegistryLogin, resolveRegistryLogin } from "../../swarm/registry-auth";
import { resolvePlacementForProject } from "../../swarm/resolve-placement";
import { loadStackGrants } from "../compose/grants";
import { getLatestDeploymentForResource } from "../project/deployments";
import { type ServiceRecord } from "./queries";
import { containerCommand } from "./start-command";
import { sanitizeSlug } from "./views";

/** `record.mounts` minus any listed host bind its stack is not granted. The
 *  grant lookup only runs when such a bind is present, which is almost never. */
async function grantedMounts(record: ServiceRecord): Promise<ServiceRecord["mounts"]> {
  if (!record.mounts.some((m) => m.type === "bind" && m.source && isGrantableHostBind(m.source))) {
    return record.mounts;
  }
  const grants = await loadStackGrants(record.service.stackId);
  return withoutUngrantedHostBinds(record.mounts, grants);
}

/** The service's container options without the capabilities its stack was not
 *  allowed. Checked here because every deploy comes through here: a grant taken
 *  back is gone with the next one. */
async function grantedOptions(
  record: ServiceRecord,
  deploymentId: string | undefined,
): Promise<ContainerOptions | null> {
  const options = record.service.containerOptions;
  if (!options?.capAdd?.some((cap) => !mayAdd(cap, []))) return options;
  const { capabilities } = await loadStackGrants(record.service.stackId);
  const [allowed, refused] = [
    options.capAdd.filter((cap) => mayAdd(cap, capabilities)),
    options.capAdd.filter((cap) => !mayAdd(cap, capabilities)),
  ];
  if (refused.length > 0) {
    const deployLog = deployLogOf(deploymentId, "deploy");
    for (const capability of refused) deployLog.line(`Warning: ${capabilityNotice(capability)}`);
    await deployLog.close();
  }
  return { ...options, capAdd: allowed };
}

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The deployed image's digest: the build's handoff for an override, else the stored one. */
function imageDigestOf(
  record: ServiceRecord,
  imageOverride: string | null | undefined,
  override: string | null | undefined,
): { imageDigest?: string } {
  const digest = imageOverride ? override : record.service.imageDigest;
  return digest && SHA256_DIGEST.test(digest) ? { imageDigest: digest } : {};
}

export async function buildSwarmSpec(
  record: ServiceRecord,
  resolvedEnv: Record<string, string>,
  projectSlug: string,
  // Runtime scope. Omitted → the base service name, so every production deploy
  // is byte-identical. A preview runs as `<base>-pr-<n>`; a NON-main
  // environment runs as `<base>-<envSlug>`, which is what lets staging's
  // `postgres` and production's `postgres` share a name in the UI while
  // remaining distinct containers.
  preview?: ScopeLike,
  // Preview builds pass their freshly-built image here instead of writing it to
  // the shared serviceResource.image column (which would clobber production's
  // image pointer). Omitted → the resource's stored image.
  imageOverride?: string | null,
  // The build worker's handoff for an overridden image: its pushed digest,
  // or null when it went to no registry.
  imageDigestOverride?: string | null,
): Promise<SwarmServiceSpec> {
  const previewId = previewIdOf(preview);
  if (previewId) await ensurePreviewDatabaseAccess(previewId);
  const serviceName = runtimeServiceName(record.service.serviceName, preview);
  // Previews must not share the base container's DNS aliases on the project
  // network: Docker round-robins same-alias containers, so production
  // traffic could land on the preview. Every alias-feeding field
  // (serviceName, internalHostname, resourceName) gets the preview scope;
  // base deploys pass through byte-identical.
  const internalHostname = runtimeServiceName(record.service.internalHostname, preview);
  // Scoped exactly like internalHostname, for the same reason.
  const composeKeyAlias = resolveComposeKeyAlias(
    record.service.composeService,
    record.service.internalHostname,
  );
  const resourceName = runtimeServiceName(record.resource.name, preview);
  // Stamp the rollout with the resource's latest deployment row. By the time
  // we build the spec the latest deployment IS the one being applied (the
  // build worker inserts the row before driving convergence; restart/expose/
  // update reapply against the current active deployment). This rides onto the
  // task labels so the deployments tab can count tasks per deployment.
  const latestDeployment = await getLatestDeploymentForResource(
    record.service.resourceId,
    previewIdOf(preview),
  );
  // Materialize file-type mounts to disk before we ship the spec to swarm.
  // A bind-mount with no source on disk causes the container to fail to
  // start with no useful error. Volume + bind types pass through verbatim,
  // except a listed host path (the docker socket) the service's stack holds no
  // install-admin grant for: stored rows predate the grant, so the
  // deploy is where it is enforced for every path that builds a spec.
  const mounts: SpecMount[] = await materializeServiceMounts(
    serviceName,
    (await grantedMounts(record)).map((m) => ({
      type: m.type,
      target: m.target,
      source: m.source,
      content: m.content,
      readOnly: m.readOnly,
    })),
  );

  // Resolve the pin to a live swarm node id. Stateless: an unresolvable pin
  // degrades to "schedule anywhere" rather than blocking the deploy. A
  // service that runs somewhere beats one that runs nowhere. Costs nothing
  // when unpinned, which is the default.
  const placement = await resolvePlacementForProject({
    placementServerId: record.resource.placementServerId,
    projectId: record.resource.projectId,
    resourceName: record.resource.name,
    stateful: false,
  });

  // Credentials for the image this deploy pulls. Resolved HERE, once, so the
  // drivers stay free of database access and there is a single place that
  // decides which credential a deploy uses. Null for a public image, and null
  // on any failure, so this can only ever turn an anonymous pull into an
  // authenticated one.
  const image = imageOverride ?? record.service.image;
  const registry = await resolveRegistryForProject(image, record.resource.projectId);

  return {
    resourceId: record.resource.id,
    placementNodeId: placement.nodeId,
    registryAuth: registry.auth,
    registryLogin: registry.login,
    resourceName,
    projectSlug: sanitizeSlug(projectSlug),
    serviceName,
    internalHostname,
    composeKeyAlias: composeKeyAlias ? runtimeServiceName(composeKeyAlias, preview) : null,
    // A distinct network namespace for each environment and preview.
    networkScopeSuffix: networkScopeSuffix(preview),
    image,
    ...imageDigestOf(record, imageOverride, imageDigestOverride),
    // Exec form as stored, except behind Railpack's `bash -c` entrypoint where
    // it has to be one shell line. See start-command.ts.
    command: containerCommand(record.service),
    entrypoint: record.service.entrypoint,
    user: record.service.containerUser,
    options: await grantedOptions(record, latestDeployment?.id),
    env: resolvedEnv,
    replicas: record.service.replicas,
    restart: {
      condition: record.service.restartCondition,
      maxAttempts: record.service.restartMaxAttempts,
      delayMs: record.service.restartDelayMs,
    },
    stopGracePeriodMs: record.service.stopGracePeriodMs,
    stopSignal: record.service.stopSignal,
    healthcheck: record.service.healthcheckCmd
      ? {
          cmd: record.service.healthcheckCmd,
          intervalMs: record.service.healthcheckIntervalMs ?? 30_000,
          timeoutMs: record.service.healthcheckTimeoutMs ?? 5_000,
          retries: record.service.healthcheckRetries ?? 3,
          startPeriodMs: record.service.healthcheckStartMs ?? 0,
        }
      : null,
    resources: {
      cpuLimit: record.service.cpuLimit != null ? Number(record.service.cpuLimit) : null,
      memoryLimitMb: record.service.memoryLimitMb,
      cpuReservation:
        record.service.cpuReservation != null ? Number(record.service.cpuReservation) : null,
      memoryReservationMb: record.service.memoryReservationMb,
    },
    ports: record.ports.map((p) => ({
      containerPort: p.containerPort,
      protocol: p.protocol,
      appProtocol: p.appProtocol,
      isPrimary: p.isPrimary,
    })),
    mounts,
    // Operator-attached extra networks (names). Joined in addition to the
    // project network; the drivers skip names that no longer exist.
    extraNetworks: record.service.extraNetworks,
    forceUpdateCounter: record.service.forceUpdateCounter,
    deploymentId: latestDeployment?.id ?? null,
  };
}

/**
 * The org that owns a project, then its credential for this image's registry.
 *
 * Split out because it must never break a deploy: a service with a PUBLIC
 * image does not care that the registry lookup failed, and turning a
 * previously-working anonymous pull into a hard failure would be a far worse
 * regression than the one this fixes. Anonymous on every unhappy path.
 */
async function resolveRegistryForProject(
  image: string,
  projectId: ProjectId,
): Promise<ResolvedRegistryLogin> {
  const anonymous: ResolvedRegistryLogin = { auth: null, login: { kind: "anonymous" } };
  const [row] = await db
    .select({ organizationId: project.organizationId })
    .from(project)
    .where(eq(project.id, projectId))
    .limit(1);
  if (!row) return anonymous;

  const resolved = await Result.tryPromise({
    try: () => resolveRegistryLogin({ image, organizationId: row.organizationId }),
    catch: (cause) => cause,
  });
  return resolved.isOk() ? resolved.value : anonymous;
}
