/**
 * The image-build step: pick a builder and run it.
 *
 * Split out of pipeline-steps.ts so that file stays within the size budget.
 * Both paths — a repo Dockerfile via `docker buildx build`, or railpack's
 * BuildKit frontend — produce the same `{ shaTag, latestTag, buildDir }` shape
 * so everything downstream stays builder-agnostic.
 */

import type { Builder, BuildConfig, ImageBuilder } from "@otterdeploy/shared/build-config";

import { readFileSync } from "node:fs";

import type { BuildOutput, TurboCacheEnv } from "./buildx";
import type { LogSink } from "./log-stream";
import type { ServiceBuildEnv } from "./railpack-env";
import type { RegistryCredentialSource } from "./registry-credential";

import { withCommitBuildArgs } from "./commit-build-args";
import { buildAndPush, pinnedImage } from "./direct-push";
import { dockerfileBuild, resolveDockerfileBuild } from "./dockerfile";
import { assertDockerfileValid } from "./dockerfile-validate";
import { railpackBuild } from "./railpack";

/**
 * Build the service image. Two paths produce the same `{ shaTag, latestTag,
 * buildDir, imageBuilder }` shape so the pipeline stays builder-agnostic
 * (`imageBuilder` names the one that ran): a repo Dockerfile
 * via `docker buildx build --load`, or railpack's BuildKit frontend. `auto`/
 * null resolves to dockerfile when one is present, else railpack. `compose`
 * resolves as railpack so the unsupported-builder fallback takes effect.
 */
export async function runImageBuild(args: {
  buildConfig: BuildConfig | null;
  builder: Builder;
  workDir: string;
  sourceSubdir: string | null;
  imageRepository: string;
  /** The image tag: the commit for a git build, the deployment id for an upload. */
  gitSha: string;
  /** The full commit being built, or null when the source is not a commit. */
  commitSha: string | null;
  cacheBuilder: string | null;
  cachePath: string | null;
  /** Per-deploy cache bypass ("Redeploy without cache"). */
  noCache: boolean;
  /** Turbo remote-cache credentials, empty when disabled. */
  turboCache: TurboCacheEnv;
  /** The service's resolved env. Railpack builds see it (build-env.ts); a
   *  Dockerfile build takes only its configured `buildArgs`, plus the commit
   *  args it declares (commit-build-args.ts). */
  serviceEnv: ServiceBuildEnv;
  /** Where the image goes. Default: this host's Docker. */
  output?: BuildOutput;
  sink: LogSink;
}): Promise<{ shaTag: string; latestTag: string; buildDir: string; imageBuilder: ImageBuilder }> {
  const { buildConfig, builder, workDir, sourceSubdir, imageRepository, gitSha } = args;
  const { cacheBuilder, cachePath, noCache, turboCache, serviceEnv, sink } = args;
  // `compose` has no dockerfile config; resolve it as railpack.
  const resolveBuilderKind = builder === "compose" ? "railpack" : builder;
  const resolution = resolveDockerfileBuild({
    builder: resolveBuilderKind,
    dockerfilePath: buildConfig?.builder === "dockerfile" ? buildConfig.dockerfilePath : null,
    workDir,
    sourceSubdir,
    // A monorepo Dockerfile lives in the app's subdir but COPYs the root
    // lockfile + sibling packages, so the CONTEXT may need to be the repo root.
    dockerfileContext: buildConfig?.builder === "dockerfile" ? buildConfig.dockerfileContext : null,
  });
  for (const warning of resolution.warnings) sink.system(warning);

  if (resolution.kind === "dockerfile") {
    // Fail fast on unsupported instructions BEFORE invoking docker, and say up
    // front what happens to a VOLUME (backed after the build, ./image-volumes).
    const dockerfile = readFileSync(resolution.dockerfilePath, "utf8");
    assertDockerfileValid(dockerfile, (m) => sink.system(m));
    const built = await dockerfileBuild({
      workDir,
      sourceSubdir,
      dockerfilePath: resolution.dockerfilePath,
      contextDir: resolution.contextDir,
      relativePath: resolution.relativePath,
      imageRepository,
      sha: gitSha,
      // Configured build-args only apply to the Dockerfile builder; an `auto`
      // build that resolves to a Dockerfile has none to configure, but still
      // learns its commit.
      buildArgs: withCommitBuildArgs({
        dockerfile,
        commitSha: args.commitSha,
        configured: (buildConfig?.builder === "dockerfile" ? buildConfig.buildArgs : null) ?? {},
      }),
      builderName: cacheBuilder,
      cachePath,
      noCache,
      output: args.output,
      sink,
    });
    return { ...built, imageBuilder: "dockerfile" };
  }
  const built = await railpackBuild({
    workDir,
    sourceSubdir,
    imageRepository,
    sha: gitSha,
    config: buildConfig?.builder === "railpack" ? buildConfig : null,
    builderName: cacheBuilder,
    cachePath,
    noCache,
    turboCache,
    serviceEnv,
    output: args.output,
    sink,
  });
  // Which builder ran is recorded with the image: it decides how the image's
  // start command reaches Railpack's `bash -c` entrypoint.
  return { ...built, imageBuilder: "railpack" };
}

/**
 * Build the service image and say what to run.
 *
 * With `pushFromBuildkit`, an operator's BuildKit pushes it to that registry
 * itself and `image` names it by digest. Without, it is loaded into this
 * host's Docker as `<repo>:<tag>`, and `digest` is null: a push, if there is
 * one, is still to come.
 */
export async function buildImage(
  args: Omit<Parameters<typeof runImageBuild>[0], "output"> & {
    pushFromBuildkit: RegistryCredentialSource | null;
  },
): Promise<Awaited<ReturnType<typeof runImageBuild>> & { image: string; digest: string | null }> {
  const { pushFromBuildkit: registry, ...build } = args;
  if (!registry) {
    const built = await runImageBuild(build);
    return { ...built, image: built.shaTag, digest: null };
  }
  const built = await buildAndPush({
    registry,
    repository: build.imageRepository,
    sink: build.sink,
    build: (output) => runImageBuild({ ...build, output }),
  });
  return { ...built, image: pinnedImage(built.shaTag, built.digest) };
}
