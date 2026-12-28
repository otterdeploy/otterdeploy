/**
 * Rolling a checked stack deploy out (./deploy.ts does the checking).
 *
 * One deploy of a stack runs at a time in this process, and a newer one
 * overtakes: a deploy whose service never gets healthy waits for as long as
 * its healthcheck allows, and the redeploy that corrects the healthcheck used
 * to wait behind it. The older deploy is told to stop, starts no further
 * service, and its row says a newer change took over.
 */
import type { DeploymentId, OrganizationId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { Result } from "better-result";
import { createHash } from "node:crypto";

import type { ParsedCompose } from "../../stack/compose";
import type { ComposeRecord } from "./queries";

import { createStackDeployLog } from "../../lib/deploy-log";
import { insertDeployment, markDeploymentFailed } from "../project/deployments";
import { markDeploymentOvertaken } from "../project/deployments-overtaken";
import { serializeRoll, stackKey } from "../service/roll-lock";
import { finalizeStackDeployment, type StackDeployStatus } from "./deploy-finalize";
import { stackGrants } from "./grants";
import { loadManifestServiceEnv } from "./manifest-service-env";
import { reconcileStackServices } from "./reconcile";

export class ComposeDeployError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComposeDeployError";
  }
}

export type StackDeployReason = "create" | "redeploy" | "env-change";

export interface ComposeDeployResult {
  /** running = all services rolled out; partial = some failed; failed = none;
   *  overtaken = a newer deploy of the stack took over before this one ended. */
  status: StackDeployStatus | "overtaken";
  deployed: number;
  /** Compose service names that failed to roll out. */
  failed: string[];
}

/** What a stack deploy rolls out, read and checked. */
export interface StackDeployPlan {
  record: ComposeRecord;
  projectSlug: string;
  organizationId: OrganizationId;
  content: string;
  parsed: ParsedCompose;
  projectVars: Record<string, string>;
  stackDir: string | undefined;
  repoBindSources: ReadonlySet<string> | undefined;
  /** See StackReconcileContext.followEnv. */
  followEnv: boolean;
  /** What the file asks for and does not get. */
  warnings: string[];
  /** For the deploy log. */
  notes: string[];
}

interface StackRun {
  deploymentId: DeploymentId;
  /** False for the build worker, which settles its own row. */
  ownsDeployment: boolean;
  reason: StackDeployReason;
  log?: RequestLogger;
}

/** The newest deploy of each stack that is rolling or in line, by what it
 *  rolls out. */
const rolling = new Map<string, string>();

/** Hashed, because the variables in it are secrets. */
function fingerprint(plan: StackDeployPlan): string {
  const { compose } = plan.record;
  const { builtImages, files } = compose;
  return createHash("sha256")
    .update(
      JSON.stringify([plan.content, plan.projectVars, builtImages, files, stackGrants(compose)]),
    )
    .digest("hex");
}

/** Is exactly this being rolled out right now? */
export function isAlreadyRolling(plan: StackDeployPlan): boolean {
  return rolling.get(plan.record.resource.id) === fingerprint(plan);
}

/**
 * Stack-level deployment row: tracks the rollout as a whole (the build worker
 * brings its own for a git stack). Each service ALSO gets its own deployment
 * row inside the reconcile, for per-service history + logs. Direct deploys
 * start at "pending", not "building". An image-only stack never builds
 * anything, and the UI renders the states differently.
 */
export async function openStackDeployment(
  plan: StackDeployPlan,
  reason: StackDeployReason,
): Promise<DeploymentId> {
  const { resource, compose } = plan.record;
  const row = await insertDeployment({
    resourceId: resource.id,
    image: compose.stackName,
    reason,
    status: "pending",
    snapshot: { compose: plan.content, services: compose.services },
  });
  return row.id;
}

/** Roll the stack out, after any deploy of it already under way has stopped.
 *  Resolves when every service has settled, or a newer deploy took over. */
export async function rollOutStack(
  plan: StackDeployPlan,
  run: StackRun,
): Promise<Result<ComposeDeployResult, ComposeDeployError>> {
  const stackId = plan.record.resource.id;
  const mine = fingerprint(plan);
  rolling.set(stackId, mine);
  try {
    return await serializeRoll(stackKey(stackId), (overtaken) => rollOutNow(plan, run, overtaken), {
      overtake: true,
    });
  } finally {
    if (rolling.get(stackId) === mine) rolling.delete(stackId);
  }
}

/** The newer deploy rolls what is saved now, this one's changes included. */
async function leaveToNewer(
  run: StackRun,
  log?: (line: string) => void,
): Promise<Result<ComposeDeployResult, ComposeDeployError>> {
  log?.("A newer deploy of this stack took over.");
  if (run.ownsDeployment) await markDeploymentOvertaken(run.deploymentId);
  return Result.ok({ status: "overtaken", deployed: 0, failed: [] });
}

async function rollOutNow(
  plan: StackDeployPlan,
  run: StackRun,
  overtaken: AbortSignal,
): Promise<Result<ComposeDeployResult, ComposeDeployError>> {
  if (overtaken.aborted) return leaveToNewer(run);
  const { record, parsed, stackDir, organizationId } = plan;
  const { id: stackResourceId, projectId } = record.resource;
  const { deploymentId } = run;
  // Scrollback + live tail for the stack deployment. The builder already logs
  // to this row for git/build stacks; the direct path used to write nothing,
  // leaving the deployment's log view empty.
  const dlog = createStackDeployLog(deploymentId);
  try {
    dlog.line(
      `Deploying stack ${record.compose.stackName}: ${parsed.services.length} service(s), reason: ${run.reason}`,
    );
    if (stackDir) {
      dlog.line(`Materialized ${record.compose.files.length} inline file(s) to ${stackDir}`);
    }
    for (const warning of plan.warnings) dlog.line(`Warning: ${warning}`);
    for (const note of plan.notes) dlog.line(note);

    // Materialize each compose service as a real service_resource owned by the
    // stack, then deploy each via the normal per-service path. This is what makes
    // logs / variables / settings / public-private work per service unchanged.
    //
    // Seed-only exposure: `record.compose.exposed` is the wizard/manifest's
    // one-time selection of which compose services should start out public,
    // never edited after create (there is no stack-level "Save exposures"
    // path anymore; public exposure is owned exclusively by each child
    // service's own Settings tab). reconcileStackServices applies this seed
    // via the normal per-service `exposeService` primitive, ONLY the first
    // time each service is materialized, so it never overwrites an operator's
    // later imperative expose/unexpose. An entry's `domain` (when the
    // wizard/manifest named one) is the public host the seed publishes at,
    // and its `port` the container port the route fronts: a service whose
    // file declares no `ports:` gets that port declared on create, which is
    // what lets the seed expose it at all.
    const exposedSeeds = new Map(record.compose.exposed.map((e) => [e.service, e]));
    // The manifest's per-child env, layered over the file's defaults the first
    // time each child materializes. See manifest-service-env.ts (od-uhot).
    const manifestServiceEnv = await loadManifestServiceEnv(
      projectId,
      organizationId,
      record.resource.name,
    );

    const reconciled = await Result.tryPromise({
      try: () =>
        reconcileStackServices(
          parsed,
          {
            projectId: projectId,
            organizationId,
            exposedSeeds,
            manifestServiceEnv,
            stackResourceId: stackResourceId,
            placementServerId: record.resource.placementServerId ?? null,
            projectSlug: plan.projectSlug,
            stackName: record.compose.stackName,
            projectVars: plan.projectVars,
            builtImages: record.compose.builtImages,
            stackDir,
            repoBindSources: plan.repoBindSources,
            // From the stack's row, written only by the install-admin grant
            // . Never from the file, which a member controls.
            hostBindGrants: stackGrants(record.compose),
            deployLog: (line) => dlog.line(line),
            overtaken,
            followEnv: plan.followEnv,
            stackResourceName: record.resource.name,
          },
          run.reason,
          run.log,
        ),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    });

    if (reconciled.isErr()) {
      dlog.line(`Stack deploy failed: ${reconciled.error.message}`);
      if (run.ownsDeployment) await markDeploymentFailed(deploymentId, reconciled.error.message);
      return Result.err(new ComposeDeployError(reconciled.error.message));
    }

    const { deployed, failed } = reconciled.value;
    if (overtaken.aborted) return await leaveToNewer(run, (line) => dlog.line(line));
    const status = await finalizeStackDeployment({
      depId: deploymentId,
      ownsDeployment: run.ownsDeployment,
      deployed,
      failed,
      total: parsed.services.length,
      log: (line) => dlog.line(line),
    });

    return Result.ok({ status, deployed, failed });
  } finally {
    await dlog.close();
  }
}
