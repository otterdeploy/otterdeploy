/**
 * The deploy-hook steps of the build pipeline: taking the project's turn,
 * running the commands, and keeping the deployment's release record
 * (@otterdeploy/api release-state) true to what happened.
 */
import type { DeploymentId } from "@otterdeploy/shared/id";

import {
  claimRelease,
  closeRelease,
  updateRelease,
} from "@otterdeploy/api/routers/deployment/release-state";
import { sleep } from "@otterdeploy/shared/promise";
import { Result } from "better-result";
import { log as globalLog } from "evlog";

import type { PipelineContext } from "./load";
import type { LogSink } from "./log-stream";

import { type HookPhase, runDeployHooks } from "./deploy-hook";
import { DeployHookError } from "./errors";
import { withRegistryAuth } from "./registry-auth";
import { type RegistryCredentialSource, resolvePushCredentials } from "./registry-credential";
import { runProcess } from "./run-process";

const HOOK_WAIT_STEP_MS = 5_000;
/** Well inside the build helper's own lifetime (handler.ts HELPER_TIMEOUT_MS). */
const HOOK_WAIT_LIMIT_MS = 20 * 60_000;

/** Get this project's turn to run hooks. Refused while an earlier hook of the
 *  same service is unresolved. */
async function takeHookTurn(
  deploymentId: DeploymentId,
  hasHooks: boolean,
  sink: LogSink,
): Promise<Result<boolean, DeployHookError>> {
  const deadline = performance.now() + HOOK_WAIT_LIMIT_MS;
  for (let told = false; ; told = true) {
    const claimed = await claimRelease(deploymentId, hasHooks);
    if (claimed.isErr()) {
      return Result.err(
        new DeployHookError({ phase: "pre-deploy", reason: claimed.error.message }),
      );
    }
    if (claimed.value !== "wait") return Result.ok(claimed.value === "claimed");
    if (performance.now() > deadline) {
      return Result.err(
        new DeployHookError({
          phase: "pre-deploy",
          reason: "another service of this project was still running its hooks after 20 minutes",
        }),
      );
    }
    if (!told)
      sink.system("pre-deploy: waiting for another service of this project to finish its hooks");
    await sleep(HOOK_WAIT_STEP_MS);
  }
}

/**
 * Get an image BuildKit pushed itself onto this host, where hooks run. Only
 * called for a service that has hooks: without one, the image never comes
 * here.
 */
export function pullForHooks(input: {
  image: string;
  registry: RegistryCredentialSource;
  sink: LogSink;
}): Promise<Result<void, DeployHookError>> {
  const { image, registry, sink } = input;
  sink.system("this service has deploy hooks, which run on this host: pulling its image here");
  return Result.tryPromise({
    try: async () =>
      withRegistryAuth(await resolvePushCredentials(registry), async (env) => {
        const pulled = await runProcess({
          cmd: "docker",
          args: ["pull", "--quiet", image],
          env,
          sink,
        });
        if (pulled.exitCode !== 0) throw new Error(`docker pull exited ${pulled.exitCode}`);
      }),
    catch: (cause) =>
      new DeployHookError({
        phase: "pre-deploy",
        reason: `could not pull the image to run hooks: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
}

/** Give the disk back when the service runs on another server. Not forced, so
 *  docker keeps an image any container here still uses. */
export async function dropHookImage(image: string, sink: LogSink): Promise<void> {
  const quiet: LogSink = { ...sink, write: () => undefined };
  await Result.tryPromise(() =>
    runProcess({ cmd: "docker", args: ["image", "rm", image], sink: quiet, echo: false }),
  );
}

interface HookStage {
  ctx: PipelineContext;
  image: string;
  deploymentId: DeploymentId;
  sink: LogSink;
}

async function runHooks(
  phase: HookPhase,
  commands: string[],
  { ctx, image, deploymentId, sink }: HookStage,
): Promise<Result<void, DeployHookError>> {
  const hooked = await runDeployHooks({
    phase,
    commands,
    image,
    projectId: ctx.project.id,
    resourceId: ctx.resource.id,
    projectSlug: ctx.project.slug,
    // Preview builds resolve hook env (migrations!) against the preview's
    // branch DBs, byte-identical to the container's own resolution.
    previewId: ctx.deployment.previewId ?? null,
    deploymentId,
    sink,
  });
  if (hooked.isErr()) {
    // Best effort: closing the release settles whatever could not be stored.
    await Result.tryPromise({
      try: () => updateRelease(deploymentId, { errorMessage: hooked.error.message }),
      catch: () => null,
    });
  }
  return hooked;
}

/** Does this deployment run any hook at all? */
export function hasDeployHooks({ service }: Pick<PipelineContext, "service">): boolean {
  return (service.preDeploy ?? []).length > 0 || (service.postDeploy ?? []).length > 0;
}

/** Pre-deploy hooks run off the new image BEFORE the rollout. The slot for db
 *  migrations. A non-zero exit short-circuits the flow so the old replicas keep
 *  serving and the bad version never rolls. */
export async function runPreDeploy(stage: HookStage): Promise<Result<void, DeployHookError>> {
  const { preDeploy } = stage.ctx.service;
  const turn = await takeHookTurn(stage.deploymentId, hasDeployHooks(stage.ctx), stage.sink);
  if (turn.isErr()) return Result.err(turn.error);
  if (!turn.value) return Result.ok(undefined);
  const hooked = await runHooks("pre-deploy", preDeploy ?? [], stage);
  if (hooked.isErr()) return hooked;
  return recordProgress(stage.deploymentId, "deploying");
}

/** Move the release on. If that cannot be stored the deployment must stop. */
function recordProgress(
  deploymentId: DeploymentId,
  state: "deploying",
): Promise<Result<void, DeployHookError>> {
  return Result.tryPromise({
    try: () => updateRelease(deploymentId, { state }),
    catch: (cause) =>
      new DeployHookError({
        phase: "pre-deploy",
        reason: `could not record that the hooks finished: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
}

/** Post-deploy hooks run AFTER the new task reaches `running`. The rollout
 *  already succeeded, so a failure does NOT flip a live deployment to "failed":
 *  the release is marked as needing attention instead. */
export async function runPostDeploy(stage: HookStage): Promise<void> {
  const commands = stage.ctx.service.postDeploy ?? [];
  if (commands.length > 0) {
    const hooked = await runHooks("post-deploy", commands, stage);
    if (hooked.isErr()) {
      stage.sink.system(`post-deploy hook failed (the app stays live): ${hooked.error.message}`);
    }
  }
  await endRelease(stage.deploymentId);
}

/** Close the deployment's release, if it has one. Never throws: the job handler
 *  closes it again once this process is gone. */
export async function endRelease(deploymentId: DeploymentId): Promise<void> {
  const closed = await Result.tryPromise({
    try: () => closeRelease(deploymentId),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  if (closed.isErr()) {
    globalLog.warn({ build: { event: "release-close-failed", deploymentId }, error: closed.error });
  }
}
