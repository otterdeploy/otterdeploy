/**
 * View types for the Service primitive plus small string/port helpers
 * shared across the handler split.
 *
 * `mapServiceView` hydrates a `ServiceRecord` into the wire-shape consumed
 * by the oRPC contract; `mapEnvVar` does the same for env-var rows.
 */

import type { DeploymentId, GitRepoId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { gitRepo } from "@otterdeploy/db/schema/git";
import { eq } from "drizzle-orm";

import { isGitlabRepo } from "../../git/gitlab-ids";
import { withPromotedPrimary } from "../../lib/primary-port";
import { runtime as activeRuntime } from "../../runtime";
import { type SwarmServiceRuntime } from "../../swarm";
import { type ServiceRecord } from "./queries";
import { serviceRuntimeName } from "./runtime-name";

// ---------------------------------------------------------------------------
// View types
// ---------------------------------------------------------------------------

/** A service's live runtime as the API reports it: the driver's answer, or
 *  `unknown` with a reason when the driver could not be read. */
export type ServiceRuntimeView = Omit<SwarmServiceRuntime, "status" | "errorMessage"> & {
  status: SwarmServiceRuntime["status"] | "unknown";
  errorMessage: string | null;
};

/** The runtime of a service whose live state could not be read. */
export function unknownRuntime(
  serviceName: string,
  networkName: string,
  reason: string,
): ServiceRuntimeView {
  return {
    serviceId: null,
    serviceName,
    networkName,
    status: "unknown",
    health: null,
    errorMessage: reason,
  };
}

export interface ServiceView {
  id: string;
  projectId: string;
  name: string;
  status: "draft" | "valid" | "invalid";

  image: string;
  imageDigest: string | null;
  command: string[] | null;
  entrypoint: string[] | null;
  /** Who the container runs as; null = the image's own user. */
  user: string | null;
  replicas: number;
  /** Non-null = paused; the replica count `service.resume` restores. */
  pausedReplicas: number | null;
  /** Server this service is pinned to, or null when the scheduler places it.
   *  Pinned means no failover. The UI has to say so wherever it's shown. */
  placementServerId: string | null;
  buildServerId: string | null;

  restart: {
    condition: "none" | "on-failure" | "any";
    maxAttempts: number | null;
    delayMs: number;
  };

  healthcheck: {
    cmd: string[] | null;
    intervalMs: number | null;
    timeoutMs: number | null;
    retries: number | null;
    startMs: number | null;
  } | null;

  resources: {
    cpuLimit: number | null;
    memoryLimitMb: number | null;
    cpuReservation: number | null;
    memoryReservationMb: number | null;
  };

  ports: Array<{
    id: string;
    containerPort: number;
    protocol: "tcp" | "udp";
    appProtocol: "http" | "tcp";
    isPrimary: boolean;
  }>;

  publicEnabled: boolean;
  publicDomain: string | null;
  internalHostname: string;
  /** Extra docker networks (names) joined in addition to the project network. */
  extraNetworks: string[];

  /** The live runtime; `errorMessage` always present (null when none). */
  runtime: ServiceRuntimeView;

  /** What deploys it: see {@link deployTriggerOf}. */
  deployTrigger: DeployTrigger | null;

  /** Whether the env on screen is the env the container runs: see
   *  {@link envLiveness}. */
  env: EnvLiveness;

  createdAt: string;
  updatedAt: string;
}

/** What `service.create` / `update` / `restart` answer: the service as saved,
 *  plus the deployment its rollout records its outcome on. Null
 *  when the change started no rollout of its own (a git/upload create waiting
 *  for its first build, an update whose roll rides a build). */
export interface ServiceMutationView extends ServiceView {
  deploymentId: DeploymentId | null;
}

/**
 * Is the service's saved env the env its container runs?
 *
 * - `pending`: a variable changed after the spec was last written with
 *   resolved env (or the spec never was, since tracking began). Not live
 *   until the service restarts.
 * - `live`: the last spec write read the env at or after its last change.
 * - `unknown`: nothing to compare (both stamps predate tracking), or a
 *   compose child, whose env reaches its container through the stack's own
 *   rollout rather than redeployOne. Said as unknown, never guessed as live.
 */
export interface EnvLiveness {
  state: "live" | "pending" | "unknown";
  changedAt: string | null;
  appliedAt: string | null;
}

export function envLiveness(service: {
  envChangedAt: Date | null;
  envAppliedAt: Date | null;
  stackId: string | null;
}): EnvLiveness {
  const changedAt = service.envChangedAt?.toISOString() ?? null;
  const appliedAt = service.envAppliedAt?.toISOString() ?? null;
  if (service.stackId) return { state: "unknown", changedAt, appliedAt };
  const changed = service.envChangedAt?.getTime();
  const applied = service.envAppliedAt?.getTime();
  if (changed === undefined) {
    return { state: applied === undefined ? "unknown" : "live", changedAt, appliedAt };
  }
  const state = applied !== undefined && applied >= changed ? "live" : "pending";
  return { state, changedAt, appliedAt };
}

export interface EnvVarView {
  id: string;
  serviceResourceId: string;
  key: string;
  /** Empty string when `sealed`: see `mapEnvVar`. */
  value: string;
  sealed: boolean;
}

// ---------------------------------------------------------------------------
// Port input normalization
// ---------------------------------------------------------------------------

export interface PortInput {
  containerPort: number;
  protocol?: "tcp" | "udp";
  appProtocol?: "http" | "tcp";
  isPrimary?: boolean;
}

/**
 * Ensure exactly one primary HTTP port. If the user didn't flag one,
 * promote the first HTTP port. No-op if there are no HTTP ports.
 *
 * The promotion rule itself lives in lib/primary-port.ts because the manifest
 * DIFF has to apply the identical rule: it used to read an omitted `primary`
 * as `false`, which this function then promoted back on write, so the change
 * was re-proposed forever (od-8kqp).
 */
export function normalizePorts(ports: PortInput[]) {
  return withPromotedPrimary(
    ports.map((p) => ({
      containerPort: p.containerPort,
      protocol: p.protocol ?? "tcp",
      appProtocol: p.appProtocol ?? "http",
      isPrimary: p.isPrimary === true,
    })),
  );
}

// ---------------------------------------------------------------------------
// View mappers
// ---------------------------------------------------------------------------

export type DeployTrigger = "push" | "ci" | "manual";

/**
 * What deploys a git-built service. A repo bound through a connected
 * installation gets the provider's push webhook, so a commit to its branch
 * deploys it. A repo bound by public URL has no installation and no webhook:
 * it builds only when someone clicks Deploy. The panel used to promise
 * "pushing to its branch deploys it" for both. A GitLab repo has no webhook
 * either, but a CI job can report its pushes (git/report-push.ts).
 */
export function deployTriggerFromRepo(repo: {
  installationId: string | null;
  providerRepoId: string;
}): DeployTrigger {
  if (!repo.installationId) return "manual";
  return isGitlabRepo(repo) ? "ci" : "push";
}

async function deployTriggerOf(service: {
  source: string;
  gitRepoId: GitRepoId | null;
}): Promise<DeployTrigger | null> {
  if (service.source !== "git" || !service.gitRepoId) return null;
  const [repo] = await db
    .select({ installationId: gitRepo.installationId, providerRepoId: gitRepo.providerRepoId })
    .from(gitRepo)
    .where(eq(gitRepo.id, service.gitRepoId))
    .limit(1);
  // A binding whose repo row is gone deploys nothing on push either.
  return repo ? deployTriggerFromRepo(repo) : "manual";
}

export async function mapServiceView(
  record: ServiceRecord,
  projectSlug: string,
  runtime?: SwarmServiceRuntime | ServiceRuntimeView,
): Promise<ServiceView> {
  const live =
    runtime ??
    (await activeRuntime().inspect({
      // The runtime name: a staging service's container is `<base>-staging`.
      serviceName: await serviceRuntimeName(record),
      projectSlug: sanitizeSlug(projectSlug),
    }));

  return {
    id: record.resource.id,
    projectId: record.resource.projectId,
    name: record.resource.name,
    status: record.resource.status,
    image: record.service.image,
    imageDigest: record.service.imageDigest,
    command: record.service.command,
    entrypoint: record.service.entrypoint,
    user: record.service.containerUser,
    replicas: record.service.replicas,
    pausedReplicas: record.service.pausedReplicas,
    placementServerId: record.resource.placementServerId ?? null,
    buildServerId: record.service.buildServerId ?? null,
    restart: {
      condition: record.service.restartCondition,
      maxAttempts: record.service.restartMaxAttempts,
      delayMs: record.service.restartDelayMs,
    },
    healthcheck: record.service.healthcheckCmd
      ? {
          cmd: record.service.healthcheckCmd,
          intervalMs: record.service.healthcheckIntervalMs,
          timeoutMs: record.service.healthcheckTimeoutMs,
          retries: record.service.healthcheckRetries,
          startMs: record.service.healthcheckStartMs,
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
      id: p.id,
      containerPort: p.containerPort,
      protocol: p.protocol,
      appProtocol: p.appProtocol,
      isPrimary: p.isPrimary,
    })),
    publicEnabled: record.service.publicEnabled,
    publicDomain: record.service.publicDomain,
    internalHostname: record.service.internalHostname,
    extraNetworks: record.service.extraNetworks,
    runtime: { ...live, errorMessage: live.errorMessage ?? null },
    deployTrigger: await deployTriggerOf(record.service),
    env: envLiveness(record.service),
    createdAt: record.resource.createdAt.toISOString(),
    updatedAt: record.resource.updatedAt.toISOString(),
  };
}

/**
 * Sealed rows are write-only: the value is masked here, at the single mapper
 * every read path funnels through, rather than at each call site, so a new
 * endpoint cannot forget to mask. Masking is unconditional on `sealed` and
 * never inspects the stored value, so a row that somehow holds plaintext
 * still cannot be read back.
 */
export function mapEnvVar(row: {
  id: string;
  serviceResourceId: string;
  key: string;
  value: string;
  sealed?: boolean;
}): EnvVarView {
  const sealed = row.sealed ?? false;
  return {
    id: row.id,
    serviceResourceId: row.serviceResourceId,
    key: row.key,
    value: sealed ? "" : row.value,
    sealed,
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function sanitizeSlug(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized.slice(0, 32) : "x";
}

/**
 * Re-exported from the leaf ../project/view-helpers rather than reimplemented.
 *
 * This module used to carry its own copy that checked only the TOP-LEVEL
 * `error.code`. Drizzle wraps the driver error, so the Postgres `23505` sits on
 * `.cause`: the copy therefore missed every real collision and misclassified
 * it as an unexpected failure. One implementation, one behaviour.
 */
export { isUniqueViolation } from "../project/view-helpers";
