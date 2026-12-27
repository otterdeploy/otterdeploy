/**
 * Build one deployment end-to-end.
 *
 *   load context  →  mark "building"
 *                 →  mint installation token
 *                 →  git clone @ sha
 *                 →  railpack build (--load into host daemon) → tags: <repo>:<sha>, <repo>:latest
 *                 →  push to external registry IFF one is bound (else local-only)
 *                 →  mark image-ready (deployment.image = <repo>:<sha>)
 *                 →  serviceResource.image := <repo>:<sha>
 *                 →  redeployOne → swarm spec update → wait for converge
 *                 →  mark "running" (or "failed" on convergence error)
 *                 →  cleanup tmpfs work dir
 *
 * The build sequence is a `Result.gen` flow: every fallible step yields a
 * tagged error (see `./errors` + `PipelineLoadError`) rather than throwing a
 * bare `Error`, so `runBuildSteps` returns a typed `Result` instead of
 * rejecting. The pipeline never throws to the caller: a failure marks the row
 * failed + logs, and surfaces the message. The handler iterates a batch of
 * deployments and must keep going if one fails. The individual steps live in
 * `./pipeline-steps`.
 */

import type { DeploymentId } from "@otterdeploy/shared/id";
import type { RedisClient } from "bun";

import { isPreviewActive, loadPreviewScope } from "@otterdeploy/api/lib/environment/load";
import { recordDeploymentConfig } from "@otterdeploy/api/routers/service/config-snapshot";
import { redeployOne } from "@otterdeploy/api/routers/service/redeploy";
import { db } from "@otterdeploy/db";
import { serviceResource } from "@otterdeploy/db/schema";
import { env } from "@otterdeploy/env/server";
import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { rm } from "node:fs/promises";

import type { PipelineContext } from "./load";

import { resolveServiceBuildEnv } from "./build-env";
import { pruneStaleBuildCache, pruneStaleBuilds } from "./build-workdir";
import { ensureBuildxBuilder, cachePathFor, type TurboCacheEnv } from "./buildx";
import { cloneRepoAtSha } from "./clone";
import { isComposeDeployment, runComposeBuild } from "./compose-build";
import { detectServiceFramework } from "./detect-framework";
import {
  BuildIsolationError,
  BuildStepError,
  InvalidDeploymentError,
  SwarmUpdateError,
} from "./errors";
import { extractTarballToWorkDir } from "./extract";
import { persistImageVolumes } from "./image-volumes";
import { loadPipelineContext, PipelineLoadError } from "./load";
import { createLogSink, type LogSink } from "./log-stream";
import { runImageBuild } from "./pipeline-image-build";
import {
  type BuildPipelineError,
  handleFailure,
  mintInstallationToken,
  pushImageIfRegistry,
  resolveBindingKind,
  checkRollout,
  resolveBuilder,
  step,
  transitionStep,
} from "./pipeline-steps";
import { runPostDeploy, runPreDeploy } from "./release-hooks";
import { markBuilding, markImageReady, markRunning } from "./state";
import { resolveTurboCacheEnv } from "./turbo-cache";

/** Mutable holder for the clone's work dir, so cleanup can remove it even
 *  when a later step fails (the dir is created mid-pipeline). */
interface WorkDirRef {
  path: string | null;
  /** True when `path` is under the data folder → a failed build's clone is kept
   *  for inspection rather than cleaned. */
  persistent: boolean;
}

/** On success the value is the immutable `:<sha>` image tag the deployment
 *  now points at; on failure it's the surfaced error message (the row has
 *  already been marked failed). The pipeline never rejects. A batch handler
 *  must keep going if one deployment fails. */
export async function runBuildPipeline(opts: {
  deploymentId: DeploymentId;
  publisher: RedisClient;
}): Promise<Result<string, string>> {
  const sink = createLogSink({ deploymentId: opts.deploymentId, publisher: opts.publisher });
  const work: WorkDirRef = { path: null, persistent: false };

  // Reclaim disk before we start (no-op unless the data folder is in use): old
  // kept-on-failure clones, and BuildKit layer-cache dirs unused past their TTL
  // (the cache has no GC of its own).
  await pruneStaleBuilds().catch(() => undefined);
  await pruneStaleBuildCache().catch(() => undefined);

  const built = await runBuildSteps(opts, sink, work);

  // On failure: mark the row + log (side effects via tapErrorAsync, runs only
  // on Err and passes the Result through), then collapse the tagged error to
  // its message for the caller.
  const outcome = (
    await built.tapErrorAsync((err) => handleFailure(opts.deploymentId, sink, err))
  ).mapError((err) => err.message);

  // Successful builds + ephemeral (tmpdir) work dirs are cleaned immediately. A
  // FAILED build under the data folder is KEPT for inspection; the TTL sweep
  // above reclaims it after BUILD_TTL_MS.
  if (work.path) {
    if (outcome.isErr() && work.persistent) {
      sink.system(`build failed; work dir kept for inspection: ${work.path}`);
    } else {
      await rm(work.path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  await sink.close();
  return outcome;
}

/** The build sequence as a Result flow. Each `yield*` unwraps an Ok value or
 *  short-circuits the whole flow with its tagged error. Returns the immutable
 *  `:<sha>` image tag the deployment now points at. */
/**
 * The preview may have been torn down (idle reaper / manual / PR close) while
 * this build ran. Rolling now would recreate containers for a closed preview
 * with no routes: an orphan nothing reaps, so the roll is skipped instead.
 */
async function previewClosedDuringBuild(
  previewId: Parameters<typeof isPreviewActive>[0] | null,
): Promise<boolean> {
  if (!previewId) return false;
  return !(await isPreviewActive(previewId));
}

/**
 * Resolve every cache lever for one build.
 *
 * Three independent layers, deliberately kept separate:
 *   - the BuildKit layer cache (a shared docker-container builder + a local
 *     cache dir keyed by image repo); best-effort, null on any failure
 *   - the per-deploy bypass, a property of THIS build rather than the service
 *   - turbo's remote cache, opt-in per service, credentials read from the
 *     service's own encrypted variables and passed only as buildx secrets
 *
 * None of them can fail a build: a cache is a speedup, never a dependency.
 */
async function resolveBuildCaches(
  ctx: PipelineContext,
  sink: LogSink,
): Promise<
  Result<
    {
      cacheBuilder: string | null;
      cachePath: string | null;
      noCache: boolean;
      turboCache: TurboCacheEnv;
    },
    BuildIsolationError
  >
> {
  // Ready the isolated rootless build backend. FAILS CLOSED: on a configured
  // install this short-circuits the whole build rather than running a tenant
  // RUN step on the unisolated host daemon (od-48w).
  const builder = await ensureBuildxBuilder(sink, {
    buildkitHost: env.BUILDKIT_HOST,
    allowUnisolated: env.BUILDER_ALLOW_UNISOLATED,
  });
  if (builder.isErr()) return Result.err(builder.error);
  const cacheBuilder = builder.value;
  const cachePath = cacheBuilder
    ? cachePathFor({
        organizationId: ctx.project.organizationId,
        projectId: ctx.project.id,
        imageRepository: ctx.imageRepository,
      })
    : null;

  const noCache = ctx.deployment.noCache === true;
  if (noCache) {
    sink.system("cache bypass requested: building without any cached layers or tasks");
  }

  const turboCache = await resolveTurboCacheEnv({
    enabled:
      ctx.service.buildConfig?.builder === "railpack"
        ? ctx.service.buildConfig.turboRemoteCache
        : false,
    projectId: ctx.project.id,
    serviceResourceId: ctx.service.resourceId,
    previewId: ctx.deployment.previewId,
    sink,
  });

  return Result.ok({ cacheBuilder, cachePath, noCache, turboCache });
}

function runBuildSteps(
  opts: { deploymentId: DeploymentId; publisher: RedisClient },
  sink: LogSink,
  work: WorkDirRef,
): Promise<Result<string, BuildPipelineError>> {
  return Result.gen(async function* () {
    // Compose stacks build N services from one repo. A separate path that
    // reuses the same builders per build-context. Image-only stacks never
    // enqueue a build, so reaching here means there's at least one `build:`.
    const isCompose = yield* await Result.tryPromise({
      try: () => isComposeDeployment(opts.deploymentId),
      catch: (cause): BuildPipelineError => new BuildStepError({ step: "dispatch", cause }),
    });
    if (isCompose) {
      return await runComposeBuild(opts, sink, work);
    }

    // loadPipelineContext throws PipelineLoadError (already tagged) on a bad
    // row; keep that tag and wrap anything else as a generic load failure.
    const ctx = yield* await Result.tryPromise({
      try: () => loadPipelineContext(opts.deploymentId),
      catch: (cause): BuildPipelineError =>
        cause instanceof PipelineLoadError ? cause : new BuildStepError({ step: "load", cause }),
    });

    yield* await transitionStep("mark-building", opts.deploymentId, markBuilding);
    sink.system(
      `build start: project=${ctx.project.slug} resource=${ctx.resource.name} sha=${ctx.deployment.gitSha ?? ctx.deployment.sourceSha ?? "unknown"}`,
    );

    // Source acquisition differs by kind: git clones a repo, upload extracts a
    // tarball the CLI staged, but both produce a populated work dir + an image
    // tag, and everything downstream is source-agnostic.
    let sourceDir: string;
    let buildTag: string;
    if (ctx.service.source === "upload") {
      // No commit sha for an uploaded source: tag the image by the unique
      // deployment id instead.
      buildTag = opts.deploymentId;
      const extracted = yield* await step("extract", () =>
        extractTarballToWorkDir({
          projectId: ctx.project.id,
          deploymentId: opts.deploymentId,
          sink,
        }),
      );
      sourceDir = extracted.workDir;
      work.path = extracted.workDir;
      work.persistent = extracted.persistent;
    } else {
      const { gitSha, gitRef } = ctx.deployment;
      if (!gitSha || !gitRef || !ctx.repo) {
        return Result.err(new InvalidDeploymentError(opts.deploymentId));
      }
      const repo = ctx.repo;
      buildTag = gitSha;

      // Public-URL bindings carry no installationId. Clone over anonymous HTTPS.
      // Installation-backed bindings mint a short-lived token + inject it. Use the
      // GitHub-side numeric id (resolved in load.ts), NOT repo.installationId,
      // which is the internal git_installation.id FK the token API can't resolve.
      const installationId = ctx.githubInstallationId;
      const bindingKind = resolveBindingKind(installationId, repo.isPrivate);
      const installationToken = yield* await mintInstallationToken(installationId);

      const cloned = yield* await step("clone", () =>
        cloneRepoAtSha({
          cloneUrl: repo.cloneUrl,
          ref: gitRef,
          sha: gitSha,
          projectId: ctx.project.id,
          deploymentId: opts.deploymentId,
          installationToken,
          bindingKind,
          sink,
        }),
      );
      sourceDir = cloned.workDir;
      work.path = cloned.workDir;
      work.persistent = cloned.persistent;
    }

    // Pick the builder, then build. Both the dockerfile and railpack paths
    // produce the same `{ shaTag, latestTag, buildDir }` shape so everything
    // below stays builder-agnostic.
    const builder = resolveBuilder(ctx.service.buildConfig, sink);

    // Ready the isolated rootless build backend + the tenant-scoped layer
    // cache. FAILS CLOSED on a configured install: a build never runs a tenant
    // RUN step on the unisolated host daemon (od-48w). An explicit opt-out
    // (BUILDER_ALLOW_UNISOLATED) is the only unisolated path, and yields a null
    // builder → no cache, default-driver `--load`.
    const caches = yield* await resolveBuildCaches(ctx, sink);

    // The service's env, for build-time frameworks (NEXT_PUBLIC_*, VITE_*) and
    // RAILPACK_* overrides. Same bag + preview scoping the container gets.
    const serviceEnv = yield* await resolveServiceBuildEnv({
      projectId: ctx.project.id,
      serviceResourceId: ctx.service.resourceId,
      previewId: ctx.deployment.previewId,
    });

    // Resolve inside the build step so any HARD throw (bad/missing Dockerfile
    // path when pinned to dockerfile) becomes a tagged BuildStepError.
    const image = yield* await step("build", () =>
      runImageBuild({
        buildConfig: ctx.service.buildConfig,
        builder,
        workDir: sourceDir,
        sourceSubdir: ctx.service.sourceSubdir,
        imageRepository: ctx.imageRepository,
        gitSha: buildTag,
        commitSha: ctx.service.source === "upload" ? null : buildTag,
        ...caches,
        serviceEnv,
        sink,
      }),
    );

    // Push only when the project binds an external registry (remote/multi-node
    // swarm needs to pull it); the local path keeps the image `--load`ed into
    // the swarm node's daemon. `imageDigest` is the content digest captured from
    // the push (`repo@sha256:…`), or null for the local path (no registry).
    const imageDigest = yield* await pushImageIfRegistry({
      registry: ctx.registry,
      image,
      sink,
    });

    yield* await step("image-ready", () => markImageReady(opts.deploymentId, image.shaTag));
    // Image build is done; everything from here (rollout + health watch) is the
    // deploy phase. Tag it so it lands in Deploy Logs, not Build Logs.
    sink.setPhase("deploy");
    sink.system(`image-ready: ${image.shaTag}; updating swarm service`);

    // Capture the detected framework from the just-analysed work tree (local
    // files only: package.json + railpack's --info-out). Stored on the row so
    // the graph renders the brand logo without ever calling the git API. Never
    // throws: returns null if nothing was detected. Read before cleanup rm's
    // the clone dir.
    const framework = await detectServiceFramework({
      workDir: sourceDir,
      sourceSubdir: ctx.service.sourceSubdir,
      buildDir: image.buildDir,
      sink,
    });

    // Preview builds must NOT write the base serviceResource.image (it's shared
    // with production, writing it would repoint production at the preview's
    // image). They carry the built tag as a spec override instead. Base builds
    // update the row as before; `imageDigest`, `framework` and `imageBuilder`
    // describe THIS build and are only persisted on the base row.
    const previewScope = await loadPreviewScope(ctx.deployment.previewId);
    const isPreview = previewScope != null;
    if (await previewClosedDuringBuild(ctx.deployment.previewId)) {
      return Result.err(
        new BuildStepError({
          step: "preview-closed",
          cause: new Error("preview was torn down during the build; skipping rollout"),
        }),
      );
    }
    // Before the service row names the new image: if a migration fails, a later
    // restart must bring back the version that matches the database.
    yield* await runPreDeploy({
      ctx,
      image: image.shaTag,
      deploymentId: opts.deploymentId,
      sink,
    });

    if (!isPreview) {
      yield* await step("set-image", () =>
        db
          .update(serviceResource)
          .set({ image: image.shaTag, imageDigest, framework, imageBuilder: image.imageBuilder })
          .where(eq(serviceResource.resourceId, ctx.resource.id)),
      );
    }

    // Every path the image declares as VOLUME gets a persistent volume (or the
    // one already attached there) BEFORE the rollout, so the first container
    // already writes to storage that outlives it. See ./image-volumes.ts.
    yield* await persistImageVolumes({
      image: image.shaTag,
      serviceResourceId: ctx.resource.id,
      serviceName: ctx.service.serviceName,
      isPreview,
      sink,
    });

    // Rollback restores the ports/health check this rolls out with.
    const record = () => recordDeploymentConfig(opts.deploymentId, ctx.resource.id);
    if (!isPreview) yield* await step("record-config", record);

    const runtime = yield* (
      await redeployOne(ctx.project.id, ctx.resource.id, ctx.project.slug, undefined, {
        previewId: ctx.deployment.previewId ?? undefined,
        imageOverride: isPreview ? image.shaTag : undefined,
        imageDigest,
      })
    ).mapError((cause) => new SwarmUpdateError(cause));
    sink.system(`swarm runtime: status=${runtime.status} health=${runtime.health ?? "n/a"}`);
    yield* await checkRollout(ctx, runtime, isPreview, sink);

    yield* await transitionStep("mark-running", opts.deploymentId, markRunning);
    sink.system(`deployment running: ${image.shaTag}`);

    await runPostDeploy({
      ctx,
      image: image.shaTag,
      deploymentId: opts.deploymentId,
      sink,
    });
    return Result.ok(image.shaTag);
  });
}
