/**
 * Pass 2 of a stack reconcile: roll out the service rows pass 1 materialized.
 *
 * Split from reconcile.ts so the two passes are separable — and because the
 * split itself is load-bearing: `${{stack.<svc>.HOST}}` resolves against a
 * SIBLING'S row while THIS service deploys, so every row in the stack has to
 * exist before any of them rolls out. Interleaving the two would make a
 * reference to a service defined later in the file fail on first deploy.
 *
 * Public exposure is seeded in that same pre-rollout pass, for the same
 * reason one step further: `${{stack.<svc>.PUBLIC_URL}}` answers from the
 * sibling's PROXY ROUTES, and `serviceExports` omits DOMAIN/PUBLIC_URL/DOMAINS
 * entirely when a service has none. Seeding exposure after the rollout (where
 * it used to live) meant the routes did not exist while env was resolving, so
 * a stack that points its own `MAIN_URL` at its public address failed its
 * FIRST deploy with an unknown-variable error and succeeded only on the
 * second. See [[seedServiceExposure]], called from reconcile.ts's pass 1.5.
 */
import type { ComposeExposed } from "@otterdeploy/shared/compose";
import type { DeploymentId, OrganizationId, ProjectId, ResourceId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { UPSTREAM_PROTOCOL_H2C, UPSTREAM_PROTOCOL_LABEL } from "@otterdeploy/shared/compose";
import { mapLimit } from "@otterdeploy/shared/promise";
import { Result } from "better-result";
import { createLogger } from "evlog";

import type { ParsedComposeService } from "../../stack/compose";
import type { SwarmServiceRuntime } from "../../swarm";

import { listProxyRoutesByResourceId, setPrimaryRouteUpstreamProtocol } from "../../caddy/queries";
import {
  insertDeployment,
  markDeploymentFailed,
  markDeploymentRunning,
} from "../project/deployments";
import { markDeploymentOvertaken } from "../project/deployments-overtaken";
import { normalizePublicHostInput } from "../service/domain-rules";
import { exposeService } from "../service/expose";
import {
  getPrimaryHttpPort,
  getServiceRecord,
  replaceServicePorts,
  setServicePublicDomain,
} from "../service/queries";
import { provisionFresh, redeployOne } from "../service/redeploy";
import { setExposedSeedPending } from "./exposed-seed";
import { friendlyServiceCollisionMessage } from "./queries";

/**
 * The slice of the reconcile context a rollout reads. Declared structurally
 * rather than imported from ./reconcile, which imports THIS module: a
 * type-only edge is still an edge, and the repo's cycle ratchet counts it.
 * `StackReconcileContext` satisfies this by shape.
 */
export interface RolloutContext {
  projectId: ProjectId;
  organizationId: OrganizationId;
  projectSlug: string;
  stackResourceId: ResourceId;
  /** Compose-service name → its exposure seed (domain "" = generated host).
   *  See StackReconcileContext.exposedSeeds. */
  exposedSeeds: ReadonlyMap<string, ComposeExposed>;
  /** See StackReconcileContext.overtaken. */
  overtaken?: AbortSignal;
}

/** One service that pass 1 committed a row for, ready to roll out. */
export interface MaterializedService {
  svc: ParsedComposeService;
  image: string;
  serviceName: string;
  resourceId: ResourceId;
  isCreate: boolean;
  /** The hostname the row actually carries, which is NOT always the bare
   *  compose key: see pickInternalHostname. The sibling-host rewrite reads it. */
  internalHostname: string;
}

function toErrorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** User-facing failure line for one compose service: a friendly collision
 *  message when the throw is a DB unique-violation, else the raw error text. */
export function describeReconcileFailure(e: unknown, svcName: string): string {
  return friendlyServiceCollisionMessage(e, svcName) ?? toErrorMessage(e);
}

/**
 * Seed-only public exposure: the wizard/manifest's `exposed` selection
 * applies ONCE, the moment a compose service is first materialized as a real
 * service_resource: via the exact same `exposeService` primitive the
 * child's own Settings toggle calls, so it lands in the single per-service
 * source of truth instead of a stack-level shadow record. Best-effort: an
 * exposure failure is logged to the deploy progress but never fails the
 * service's otherwise-successful rollout.
 *
 * A seed that failed is not dropped: its entry is marked
 * `seedPending`, and every later deploy of the stack tries it again until it
 * lands. Only a pending seed re-fires, and only while the child has no route
 * at all, so a landed seed never re-fires and never undoes an operator's own
 * expose/unexpose (unexpose keeps the routes; an operator who exposed the
 * child by hand meanwhile has routes too, and the pending mark is cleared).
 */
export async function seedServiceExposure(
  ctx: RolloutContext,
  isCreate: boolean,
  svcName: string,
  resourceId: ResourceId,
  /** The service's compose labels, for the `otterdeploy.*` keys the edge
   *  reads. See UPSTREAM_PROTOCOL_LABEL. */
  labels: Record<string, string>,
  log: RequestLogger | undefined,
  progress: (line: string) => void,
): Promise<void> {
  const seed = ctx.exposedSeeds.get(svcName);
  if (seed === undefined) return;
  if (!isCreate) {
    if (seed.seedPending !== true) return;
    if ((await listProxyRoutesByResourceId(resourceId)).length > 0) {
      // The operator published (or unpublished) the child themselves.
      await setExposedSeedPending(ctx.stackResourceId, svcName, false);
      return;
    }
    await ensureSeedPort(ctx.projectId, resourceId, seed.port);
  }
  const seedDomain = seed.domain;
  const seedLog = log ?? createLogger({ operation: "compose.seed-expose" });

  // The wizard/manifest named an explicit public domain for this service
  // (e.g. the template's edited address variable). Record it as the child's
  // own domain override BEFORE exposing: `exposeService` resolves the host
  // through that override, so the route is minted at exactly the domain the
  // operator chose instead of the name-derived generated one.
  if (seedDomain !== "") {
    const host = normalizePublicHostInput(seedDomain);
    if (host) {
      await setServicePublicDomain(resourceId, host);
    } else {
      progress(
        `Service ${svcName}: exposed domain "${seedDomain}" isn't a usable hostname; using the generated host instead.`,
      );
    }
  }
  const seeded = await Result.tryPromise({
    try: () =>
      exposeService(
        { projectId: ctx.projectId, organizationId: ctx.organizationId, resourceId },
        // Skip the "confirm the sslip.io fallback" prompt a manual toggle
        // would show. There's no operator present to answer it mid-rollout.
        true,
        seedLog,
      ),
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
  if (seeded.isErr()) {
    progress(`Service ${svcName}: seed expose failed, ${toErrorMessage(seeded.error)}`);
  } else if (seeded.value.isErr()) {
    progress(`Service ${svcName}: seed expose failed, ${seeded.value.error.message}`);
  } else {
    progress(
      `Service ${svcName}: exposed publicly at ${seeded.value.value.publicDomain ?? "generated host"}.`,
    );
    await applyUpstreamProtocol(svcName, resourceId, labels, progress);
  }
  // Landed: never again. Failed: the next deploy of the stack retries it.
  const landed = seeded.isOk() && seeded.value.isOk();
  if (landed === (seed.seedPending === true)) {
    await setExposedSeedPending(ctx.stackResourceId, svcName, !landed);
  }
}

/**
 * A pending seed's port, made the child's primary http port when it has none.
 *
 * A child created before the seed's port was declared on create (see
 * `withExposedPort` in ./reconcile-map.ts) came up with no port, which is
 * exactly why its expose failed ("has no HTTP port to expose"). Retrying the
 * expose alone would fail the same way forever. A child that already has an
 * http port keeps it: that is the operator's (or the file's) choice.
 */
async function ensureSeedPort(
  projectId: ProjectId,
  resourceId: ResourceId,
  seedPort: number,
): Promise<void> {
  const record = await getServiceRecord(projectId, resourceId);
  if (!record || getPrimaryHttpPort(record.ports)) return;
  // A udp/tcp entry at that port is left alone: the edge cannot front it.
  if (record.ports.some((p) => p.containerPort === seedPort)) return;
  await replaceServicePorts(resourceId, [
    ...record.ports.map((p) => ({
      containerPort: p.containerPort,
      protocol: p.protocol,
      appProtocol: p.appProtocol,
      isPrimary: false,
    })),
    { containerPort: seedPort, protocol: "tcp", appProtocol: "http", isPrimary: true },
  ]);
}

/**
 * Honour `otterdeploy.upstream.protocol: h2c` on a service that just gained a
 * route.
 *
 * Applied here, after the route exists, because `exposeService` mints routes
 * without ever seeing the compose file the service came from. Seed-only like
 * the exposure itself: a later edit in the route's own panel is the operator's
 * and must not be reconciled away.
 *
 * Best-effort. A stack whose upstream protocol could not be recorded is still
 * a stack that deployed; the failure is reported and the route keeps the
 * HTTP/1.1 default, which is wrong for gRPC but breaks nothing else.
 */
async function applyUpstreamProtocol(
  svcName: string,
  resourceId: ResourceId,
  labels: Record<string, string>,
  progress: (line: string) => void,
): Promise<void> {
  if (labels[UPSTREAM_PROTOCOL_LABEL] !== UPSTREAM_PROTOCOL_H2C) return;
  const wrote = await Result.tryPromise({
    try: () => setPrimaryRouteUpstreamProtocol(resourceId, "h2c"),
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
  if (wrote.isErr()) {
    progress(
      `Service ${svcName}: exposed, but the edge could not be set to dial it over h2c, ${toErrorMessage(wrote.error)}`,
    );
  } else if (!wrote.value) {
    progress(`Service ${svcName}: exposed, but has no primary route to set h2c on.`);
  } else {
    progress(`Service ${svcName}: edge will dial it over h2c (gRPC upstream).`);
  }
}

/**
 * Settle one service's deployment row from its rollout outcome and report
 * whether it came up. Returns `true` only for a service that actually reached
 * a running state; every failure path marks the deployment failed and writes
 * one operator-readable progress line first.
 *
 * Split out so the reconcile loop reads as "roll out, settle, continue on
 * failure": the three-way outcome (threw / swarm reported error / running) is
 * the same shape for every service and doesn't need re-deciding per iteration.
 */
async function settleServiceRollout<E>(input: {
  deploymentId: DeploymentId;
  /** Generic in the error arm: the caller's rollout is `provisionFresh`,
   *  `redeployOne`, or a bare `Error` for a vanished row: all three settle
   *  identically, and only `toErrorMessage` ever touches the payload. */
  rolled: Result<SwarmServiceRuntime, E>;
  composeServiceName: string;
  progress: (line: string) => void;
}): Promise<boolean> {
  const { rolled, composeServiceName: svcName, progress } = input;
  if (rolled.isErr()) {
    const message = toErrorMessage(rolled.error);
    await markDeploymentFailed(input.deploymentId, message);
    progress(`Service ${svcName}: failed, ${message}`);
    return false;
  }
  if (rolled.value.undecided) {
    // Neither came up nor failed: a newer deploy, or a pause, has it now.
    await markDeploymentOvertaken(input.deploymentId);
    progress(`Service ${svcName}: a newer change took over.`);
    return true;
  }
  if (rolled.value.status === "error") {
    // Prefer the swarm task's own failure reason (e.g. an image that can't
    // be pulled) over a generic "errored". That message is all the user
    // sees on a stack that never came up.
    const detail = rolled.value.errorMessage ?? "swarm reported an error state";
    await markDeploymentFailed(input.deploymentId, `${svcName}: ${detail}`);
    progress(`Service ${svcName}: failed, ${detail}`);
    return false;
  }
  // Only a still-in-flight row: a cancel that landed during the rollout wins.
  // The service itself did come up, so it still counts as rolled out.
  await markDeploymentRunning(input.deploymentId);
  progress(`Service ${svcName}: rolled out.`);
  return true;
}

/**
 * How many services roll out at once.
 *
 * Four, not unbounded: the work is dominated by image pulls against a single
 * Docker daemon, so more parallelism stops buying wall-clock and starts
 * competing for the same disk and network. Four covers the common shape (an
 * app, a worker, a database, a cache) in one wave and still bounds a
 * twenty-service monorepo.
 */
const ROLLOUT_CONCURRENCY = 4;

/**
 * Roll out every materialized service. Never throws: a service that fails is
 * reported, and the rest still deploy.
 *
 * Bounded-concurrent, not serial. Each iteration opens its own deployment row,
 * provisions or redeploys, and WAITS for that service to converge, so a stack
 * cost the sum of its services: openstatus's eight images pulled and settled
 * one after another while seven cards sat at "queued".
 *
 * Nothing in the loop depended on that order. Pass 1 has already materialized
 * every row precisely so `${{stack.<svc>.HOST}}` resolves against a sibling
 * that may deploy later, and pass 1.5 seeded exposure for the same reason one
 * step further, so by the time this runs each service is independent. Compose
 * `depends_on` is not honoured here either way: Swarm has no such ordering,
 * and the old loop walked file order, not the dependency graph.
 *
 * Capped rather than unbounded: these are image pulls against one daemon, and
 * a stack the size of a monorepo should not open forty at once.
 */
export async function rolloutMaterialized(input: {
  ctx: RolloutContext;
  materialized: ReadonlyArray<MaterializedService>;
  reason: "create" | "redeploy" | "env-change";
  progress: (line: string) => void;
  log?: RequestLogger;
}): Promise<{ deployed: number; failed: string[] }> {
  const { ctx, materialized, reason, progress, log } = input;

  const results = await mapLimit(
    materialized.map(({ svc, image, serviceName, resourceId, isCreate }) => async () => {
      // This service's own deployment row, once opened. Hoisted so the catch can
      // SETTLE it: an unsettled row sits at "pending" forever, and the graph
      // reads a stack member's pending row as "Building", so a stack whose
      // Deployments tab said FAILED six hours ago still showed a spinner. The
      // periodic reconciler can't save us either: it protects any row owned by an
      // in-flight deploy job, which this one is for as long as the stack deploy
      // runs. The code that opens the row owns closing it.
      let openDeploymentId: DeploymentId | null = null;
      if (ctx.overtaken?.aborted) return { name: svc.name, ok: true };
      try {
        // One deployment row per service per reconcile → its own build/deploy
        // history + logs. buildSwarmSpec stamps this (latest) deployment's id onto
        // the swarm tasks, so the Deployments tab groups tasks correctly. The
        // image is prebuilt/pulled (nothing compiles here) so the row starts at
        // "pending", not "building".
        const dep = await insertDeployment({
          resourceId,
          image,
          reason: isCreate ? "create" : reason === "create" ? "create" : "redeploy",
          status: "pending",
          snapshot: { stack: ctx.stackResourceId, composeService: svc.name },
        });
        openDeploymentId = dep.id;

        progress(
          `Service ${svc.name}: ${isCreate ? "creating" : "updating"} ${serviceName} from ${image}…`,
        );

        // Provision (fresh) or update (existing) the swarm service via the EXISTING
        // per-service primitive: same path a standalone service deploys through.
        const rolled = isCreate
          ? await (async () => {
              const record = await getServiceRecord(ctx.projectId, resourceId);
              if (!record) return Result.err(new Error("Service row vanished after create"));
              return provisionFresh(ctx.projectId, record, ctx.projectSlug, log);
            })()
          : await redeployOne(ctx.projectId, resourceId, ctx.projectSlug, log, {
              overtake: true,
              overtakenBy: ctx.overtaken,
            });

        const rolledOut = await settleServiceRollout({
          deploymentId: dep.id,
          rolled,
          composeServiceName: svc.name,
          progress,
        });
        // Settled either way; nothing left for the catch to close.
        openDeploymentId = null;
        return { name: svc.name, ok: rolledOut };
      } catch (e) {
        const detail = describeReconcileFailure(e, svc.name);
        progress(`Service ${svc.name}: failed, ${detail}`);
        // Close this service's own row, so its card stops reading "Building".
        // Best-effort: a DB that just threw must not also abort the loop.
        if (openDeploymentId) {
          await markDeploymentFailed(openDeploymentId, detail).catch(() => undefined);
        }
        return { name: svc.name, ok: false };
      }
    }),
    ROLLOUT_CONCURRENCY,
  );

  return {
    deployed: results.filter((r) => r.ok).length,
    failed: results.flatMap((r) => (r.ok ? [] : [r.name])),
  };
}
