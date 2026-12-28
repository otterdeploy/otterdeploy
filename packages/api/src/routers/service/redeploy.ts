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
import { OutdatedSpecError, RollOvertakenError } from "../../swarm/rollout-control";
import { ServiceNotFoundError, type ResolveError } from "./errors";
import { type AppliedSpec, applySpec } from "./image-access";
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
  // An infra error (no reachable manager, a refused image, …) comes back as an
  // errored runtime, never a throw: that would crash the whole
  // `manifest.apply` (HTTP 500, "Apply failed") and strand a draft row. The
  // resource lands marked `invalid` instead, shown as an error node on the
  // graph and recoverable via the panel's redeploy.
  const { runtime: result, reachedRuntime } = await applySpec(swarmSpec, {
    apply: (spec) => runtime().provision(spec, log),
    networkName: record.service.networkName,
    log,
  });
  await updateServiceResourceStatus(
    record.service.resourceId,
    result.status === "error" ? "invalid" : "valid",
  );
  if (reachedRuntime) await markServiceEnvApplied(record.service.resourceId, envReadAt);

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
   *  it (a pause, a resume, a stack's redeploy; see roll-lock.ts). */
  overtake?: boolean;
  /** Fires when what this roll is part of (a stack's deploy) was overtaken. */
  overtakenBy?: AbortSignal;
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
    async (byRoll) => {
      const overtaken = opts?.overtakenBy ? AbortSignal.any([byRoll, opts.overtakenBy]) : byRoll;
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

/**
 * Hand the spec to the runtime. An infra error becomes an errored runtime
 * (see applySpec): `env set` persists the variable before it rolls, so a throw
 * here would report a saved value as an INTERNAL_SERVER_ERROR.
 */
async function writeSpec(
  { signal, overtaken, last, log, opts }: RollInput,
  record: ServiceRecord,
  swarmSpec: SwarmServiceSpec,
): Promise<AppliedSpec | "outdated"> {
  // A preview runs beside its base service: what is saved there is not its own.
  const isBase = !opts?.previewId;
  const control = isBase ? { signal, outdated: () => configChanged(record) } : { signal };
  const applied = await applySpec(swarmSpec, {
    apply: (spec) => runtime().update(spec, log, control),
    networkName: record.service.networkName,
    previewId: opts?.previewId,
    log,
  });
  if (isBase && !last && !overtaken.aborted) {
    const refused = applied.cause instanceof OutdatedSpecError;
    if (refused || (await runStateChanged(record))) return "outdated";
  }
  if (!(applied.cause instanceof RollOvertakenError)) return applied;
  return { ...applied, runtime: { ...applied.runtime, undecided: true } };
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
  const { runtime: result, reachedRuntime } = written;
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
