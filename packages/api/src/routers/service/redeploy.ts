/**
 * Redeploy primitives: re-apply a single service to Swarm and optionally
 * fan out to its transitive dependents (services that reference it via
 * `${{<name>.<VAR>}}` env tokens).
 */
import type { PreviewId, ProjectId, ResourceId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { Result } from "better-result";

import type { SwarmServiceRuntime, SwarmServiceSpec } from "../../swarm";

import { loadPreviewScope } from "../../lib/environment/load";
import { resolveRuntimeScope } from "../../lib/environment/runtime-scope";
import { findTransitiveDependents, resolveServiceEnv } from "../../lib/variables";
import { runtime } from "../../runtime";
import { OutdatedSpecError } from "../../swarm/rollout-control";
import { ServiceNotFoundError, type ResolveError } from "./errors";
import {
  bumpForceUpdateCounter,
  getServiceRecord,
  markServiceEnvApplied,
  type ServiceRecord,
  updateServiceResourceStatus,
} from "./queries";
import { configChanged, runStateChanged } from "./roll-freshness";
import { rollKey, serializeRoll } from "./roll-lock";
import { settleBaseRoll } from "./roll-settle";
import { buildSwarmSpec } from "./spec";
import { sanitizeSlug } from "./views";
/**
 * Resolve env for a freshly-created `ServiceRecord` and provision its
 * swarm service. Mirrors `redeployOne` but uses `provisionSwarmService`
 * for the create path. Returns the live runtime on success.
 */
export async function provisionFresh(
  projectId: ProjectId,
  record: ServiceRecord,
  projectSlug: string,
  log?: RequestLogger,
): Promise<Result<SwarmServiceRuntime, ResolveError>> {
  return serializeRoll(rollKey(record.service.resourceId), () =>
    provisionFreshNow(projectId, record, projectSlug, log),
  );
}

async function provisionFreshNow(
  projectId: ProjectId,
  record: ServiceRecord,
  projectSlug: string,
  log?: RequestLogger,
): Promise<Result<SwarmServiceRuntime, ResolveError>> {
  // Git-sourced services start life with a placeholder image (no build
  // has happened yet). Skip the swarm provision step. The build worker
  // will set the real image + drive convergence on first push. Return a
  // synthetic "pending" runtime so callers don't see an error.
  if (isPendingImage(record.service.image)) {
    await updateServiceResourceStatus(record.service.resourceId, "valid");
    return Result.ok({
      serviceId: null,
      serviceName: record.service.serviceName,
      networkName: record.service.networkName,
      status: "starting",
      health: null,
    });
  }

  // Taken before the read: see markServiceEnvApplied. A `Date` because the
  // timestamp column demands one (the drizzle seam).
  const envReadAt = new Date();
  const resolved = await resolveServiceEnv(projectId, record.service.resourceId);
  if (resolved.isErr()) {
    await updateServiceResourceStatus(record.service.resourceId, "invalid");
    return Result.err(resolved.error);
  }

  const swarmSpec = await buildSwarmSpec(
    record,
    resolved.value,
    sanitizeSlug(projectSlug),
    await resolveRuntimeScope(record.resource),
  );
  // provisionSwarmService THROWS on any Docker/Swarm infra error (no
  // reachable manager, network create failure, …). Letting that escape
  // would crash the whole `manifest.apply` (a single unreachable swarm →
  // HTTP 500, "Apply failed") and strand a draft row. Convert it into an
  // errored runtime instead: the resource lands marked `invalid` and shows
  // as an error node on the graph, recoverable via the panel's redeploy.
  // Far better than a 500 that deploys nothing visible.
  const provisioned = await Result.tryPromise({
    try: () => runtime().provision(swarmSpec, log),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  const result: SwarmServiceRuntime = provisioned.isOk()
    ? provisioned.value
    : erroredRuntime(record, provisioned.error);
  if (provisioned.isErr()) {
    log?.set({
      provisionError: {
        service: record.service.serviceName,
        reason: provisioned.error,
      },
    });
  }
  await updateServiceResourceStatus(
    record.service.resourceId,
    result.status === "error" ? "invalid" : "valid",
  );
  if (provisioned.isOk()) await markServiceEnvApplied(record.service.resourceId, envReadAt);

  return Result.ok(result);
}

/** Placeholder images used by git-sourced services before their first build. */
function isPendingImage(image: string): boolean {
  return image.startsWith("pending:");
}

export interface RedeployOptions {
  /** Target a PR preview. Omitted → the base deploy, byte-identical to
   *  production behavior. */
  previewId?: PreviewId;
  /** Use this image in the spec instead of the stored serviceResource.image.
   *  Preview builds pass their built tag here so they don't clobber the base. */
  imageOverride?: string;
  /** The build worker's handoff: the built image's content digest when it
   *  was pushed to a registry, null when it exists only on the build host. */
  imageDigest?: string | null;
  /** Take over from every earlier roll of this service instead of waiting for
   *  it (a pause or a resume; see roll-lock.ts). */
  overtake?: boolean;
  /** Stop waiting for the outcome after this long. The roll is not undone:
   *  what runs is reported as it stands. */
  waitMs?: number;
}

/** Roll one service (see redeployOneNow), after any roll of it already under
 *  way in this process has finished (./roll-lock.ts). */
export async function redeployOne(
  projectId: ProjectId,
  resourceId: ResourceId,
  projectSlug: string,
  log?: RequestLogger,
  opts?: RedeployOptions,
): Promise<Result<SwarmServiceRuntime, ServiceNotFoundError | ResolveError>> {
  // Counted from here, so time spent behind another roll is included.
  const timeUp = opts?.waitMs === undefined ? null : AbortSignal.timeout(opts.waitMs);
  return serializeRoll(
    rollKey(resourceId, opts?.previewId),
    async (overtaken) => {
      // Bump ForceUpdate BEFORE loading the record so buildSwarmSpec
      // serializes the new counter into TaskTemplate.ForceUpdate. Without
      // this, "redeploy" with no spec changes would no-op at swarm. The
      // task would never roll because nothing in the diff'd template
      // changed. updateService callers, env-var setters, and expose paths
      // all funnel through redeployOne, so doing it here covers every
      // redeploy entry point instead of relying on each handler to remember.
      await bumpForceUpdateCounter(resourceId);
      const signal = timeUp ? AbortSignal.any([overtaken, timeUp]) : overtaken;
      let attemptsLeft = MAX_ROLL_ATTEMPTS;
      for (;;) {
        attemptsLeft -= 1;
        const rolled = await redeployOneNow({
          projectId,
          resourceId,
          projectSlug,
          signal,
          overtaken,
          last: attemptsLeft === 0,
          log,
          opts,
        });
        if (rolled !== "outdated") return rolled;
      }
    },
    { overtake: opts?.overtake },
  );
}

/** How often a roll starts over because the saved config changed under it. */
const MAX_ROLL_ATTEMPTS = 5;

interface RollInput {
  projectId: ProjectId;
  resourceId: ResourceId;
  projectSlug: string;
  /** Stop waiting: overtaken, or out of time. */
  signal: AbortSignal;
  /** Only the first of the two: a newer roll is next in line. */
  overtaken: AbortSignal;
  /** No further attempt follows, so this one reports whatever happened. */
  last: boolean;
  log?: RequestLogger;
  opts?: RedeployOptions;
}

/** The runtime as reported when the driver threw: nothing is known to run. */
function erroredRuntime(record: ServiceRecord, errorMessage: string): SwarmServiceRuntime {
  return {
    serviceId: null,
    serviceName: record.service.serviceName,
    networkName: record.service.networkName,
    status: "error",
    health: null,
    errorMessage,
  };
}

/**
 * Hand the spec to the runtime.
 *
 * runtime().update() THROWS on any Docker/Swarm infra error (unreachable
 * manager, image pull failure, …). Exactly like provisionFresh's provision
 * call. Unwrapped, that throw escapes to the caller and 500s an operation
 * whose DB write already succeeded: `env set` persists the variable, then
 * this throw surfaces as INTERNAL_SERVER_ERROR even though the value was
 * saved (and the handler's manifest back-sync is skipped). Mirror
 * provisionFresh: convert the throw into an errored runtime so the write
 * reports success and the resource shows an error node, recoverable via a
 * later redeploy once the infra is reachable.
 */
async function writeSpec(
  { signal, overtaken, last, log, opts }: RollInput,
  record: ServiceRecord,
  swarmSpec: SwarmServiceSpec,
): Promise<{ result: SwarmServiceRuntime; reachedRuntime: boolean } | "outdated"> {
  // A preview runs beside its base service: what is saved there is not its own.
  const isBase = !opts?.previewId;
  const control = isBase ? { signal, outdated: () => configChanged(record) } : { signal };
  const updated = await Result.tryPromise({
    try: () => runtime().update(swarmSpec, log, control),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
  if (isBase && !last && !overtaken.aborted) {
    const refused = updated.isErr() && updated.error instanceof OutdatedSpecError;
    if (refused || (await runStateChanged(record))) return "outdated";
  }
  if (updated.isOk()) return { result: updated.value, reachedRuntime: true };
  const reason = updated.error.message;
  log?.set({ redeployError: { service: record.service.serviceName, reason } });
  return { result: erroredRuntime(record, reason), reachedRuntime: false };
}

/** One attempt. "outdated" when another process changed the service meanwhile
 *  (./roll-freshness.ts): what is saved now has to be rolled instead. */
async function redeployOneNow(
  input: RollInput,
): Promise<Result<SwarmServiceRuntime, ServiceNotFoundError | ResolveError> | "outdated"> {
  const { projectId, resourceId, projectSlug, opts } = input;
  const record = await getServiceRecord(projectId, resourceId);
  if (!record) {
    return Result.err(new ServiceNotFoundError({ resourceId }));
  }

  const envReadAt = new Date();
  const resolved = await resolveServiceEnv(projectId, resourceId, opts?.previewId);
  if (resolved.isErr()) {
    // A preview override resolve failure must not corrupt the BASE resource's
    // status: the base row is shared across production and every preview.
    if (!opts?.previewId) await updateServiceResourceStatus(resourceId, "invalid");
    return Result.err(resolved.error);
  }

  // A preview already belongs to one environment, so it names itself; only a
  // non-preview deploy falls through to the environment suffix.
  const previewScope =
    (await loadPreviewScope(opts?.previewId)) ?? (await resolveRuntimeScope(record.resource));
  const swarmSpec = await buildSwarmSpec(
    record,
    resolved.value,
    sanitizeSlug(projectSlug),
    previewScope,
    opts?.imageOverride,
    opts?.imageDigest,
  );
  const written = await writeSpec(input, record, swarmSpec);
  if (written === "outdated") return written;
  const { result, reachedRuntime } = written;
  // Same guard: a preview roll's outcome never rewrites the base status. A
  // rolled-back rollout leaves the resource `valid`: its previous version is
  // still the one serving, only this deploy failed. It is also
  // the one case where the update "succeeded" but the new env is NOT what the
  // container runs, so it does not count as applied.
  if (!opts?.previewId) await settleBaseRoll(record, result, reachedRuntime, envReadAt);

  return Result.ok(result);
}

/** Roll a service, then every service that references it. Ok carries the
 *  service's OWN runtime after its roll: a roll that errored is still Ok
 *  (the write that asked for it succeeded), so a caller whose success means
 *  "now running" (rollback) reads `status` itself. */
export async function redeployAndFanOut(
  projectId: ProjectId,
  resourceId: ResourceId,
  projectSlug: string,
  log: RequestLogger,
): Promise<Result<SwarmServiceRuntime, ServiceNotFoundError | ResolveError>> {
  const result = await redeployOne(projectId, resourceId, projectSlug, log);
  if (result.isErr()) return Result.err(result.error);
  const dependents = await redeployDependents(projectId, resourceId, projectSlug, log);
  if (dependents.isErr()) return Result.err(dependents.error);
  return Result.ok(result.value);
}

/** Roll every service that references this one (its `${{<name>.<VAR>}}`
 *  tokens resolve against this service's current row), without rolling the
 *  service itself. The fan-out half of {@link redeployAndFanOut}, on its own
 *  for a change whose own rollout rides a build that is about to run. */
export async function redeployDependents(
  projectId: ProjectId,
  resourceId: ResourceId,
  projectSlug: string,
  log: RequestLogger,
): Promise<Result<true, ServiceNotFoundError | ResolveError>> {
  const sourceRecord = await getServiceRecord(projectId, resourceId);
  if (!sourceRecord) return Result.ok(true);

  const dependents = await findTransitiveDependents({
    projectId,
    targetResourceId: resourceId,
    targetResourceName: sourceRecord.resource.name,
  });

  log.set({ fanout: { count: dependents.length } });

  for (const depId of dependents) {
    const depResult = await redeployOne(projectId, depId, projectSlug, log);
    if (depResult.isErr()) {
      // One failed dependent shouldn't undo the rest, but we surface the first error.
      return Result.err(depResult.error);
    }
  }

  return Result.ok(true);
}
