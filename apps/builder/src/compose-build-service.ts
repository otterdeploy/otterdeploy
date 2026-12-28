/**
 * Build (and optionally push) a single `build:` service of a compose stack.
 *
 * Split out of `compose-build.ts` so the per-service step is self-contained:
 * it resolves the build method (Dockerfile vs Railpack) for the service's
 * context subdir, builds its own image (`<repo>-<service>:<sha>`), and pushes
 * to the bound registry when one exists. Returns the immutable `:<sha>` tag the
 * stack will reference. Mirrors the pipeline's single-service builder.
 */

import type { StackBuildVars } from "@otterdeploy/api/routers/compose/build-vars";

import { type ParsedBuild } from "@otterdeploy/api/stack/compose/types";
import { splitRef } from "@otterdeploy/shared/image-ref";
import { Result } from "better-result";
import { readFileSync } from "node:fs";

import type { LogSink } from "./log-stream";
import type { ServiceBuildEnv } from "./railpack-env";

import { type BuildOutput, cachePathFor, LOAD_OUTPUT } from "./buildx";
import { withCommitBuildArgs } from "./commit-build-args";
import { type ComposeBuildArgs, resolveComposeBuildArgs } from "./compose-build-args";
import { buildAndPush, pinnedImage } from "./direct-push";
import { dockerPush } from "./docker-push";
import { dockerfileBuild, resolveDockerfileBuild } from "./dockerfile";
import { assertDockerfileValid } from "./dockerfile-validate";
import { BuildStepError, RemoteBuildError } from "./errors";
import { railpackBuild } from "./railpack";
import { type RegistryCredentialSource, resolvePushCredentials } from "./registry-credential";

/** Every `--build-arg` of one Dockerfile build: the compose file's own, plus
 *  the commit args the Dockerfile declares and the file does not set. */
function dockerfileArgs(input: {
  own: ComposeBuildArgs;
  dockerfile: string;
  commitSha: string | null;
  sink: LogSink;
}): Record<string, string> {
  const args = withCommitBuildArgs({ ...input, configured: input.own.values });
  const unset = input.own.unset.filter((name) => !Object.hasOwn(args, name));
  if (unset.length > 0) {
    input.sink.system(
      `build.args: ${unset.join(", ")} not passed: no value in the compose file, and no variable ` +
        "of that name on this stack. The Dockerfile's default applies",
    );
  }
  return args;
}

/**
 * The same args for a service without a Dockerfile, which Railpack builds.
 * There is no `ARG` to receive them, so the build commands see them as
 * environment variables: that is what a person who writes
 * `NEXT_PUBLIC_API_URL` under `build.args` wants. They are the only variables
 * this build gets; the service's `environment` is for the running container.
 */
function railpackEnv(serviceName: string, own: ComposeBuildArgs, sink: LogSink): ServiceBuildEnv {
  const names = Object.keys(own.values);
  if (names.length > 0) {
    sink.system(
      `${serviceName} has no Dockerfile, so its build.args are set as environment variables ` +
        `during the build: ${names.join(", ")}`,
    );
  }
  if (own.unset.length > 0) {
    sink.system(
      `build.args: ${own.unset.join(", ")} not set: no value in the compose file, and no variable ` +
        "of that name on this stack",
    );
  }
  return { env: own.values, secretValues: own.secrets };
}

/** Where a remote BuildKit puts one compose service's image. */
export interface ComposePushTarget {
  /** The repository of the service's own `image:`, without its tag. */
  imageRepository: string;
  registry: RegistryCredentialSource;
}

/**
 * The push target `image:` names, which is what `docker compose push` would
 * use, or why it cannot be one. Only asked when this install builds on another
 * machine: a stack built on this host stays in its Docker.
 */
export function composePushRepository(service: {
  name: string;
  image: string | null;
}): Result<string, RemoteBuildError> {
  const refuse = (problem: string) =>
    Result.err(
      new RemoteBuildError(
        `This install builds on a separate BuildKit machine, but ${problem}, so there is nowhere to ` +
          `put the image built for "${service.name}". Add \`image: <registry>/<repository>\` beside ` +
          `its \`build:\` and a matching registry credential, then deploy again.`,
      ),
    );
  if (!service.image) return refuse("the compose file names no image for this service");
  if (service.image.includes("$")) return refuse(`its image (${service.image}) holds a variable`);
  return Result.ok(splitRef(service.image.split("@")[0] ?? service.image).repo);
}

/** Build one compose `build:` service to its own image and push it when the
 *  stack binds an external registry. Resolves to the `:<sha>` tag, pinned by
 *  digest when a remote BuildKit pushed it. */
export function buildComposeService(args: {
  serviceName: string;
  build: ParsedBuild;
  /** What `${VAR}` in `build.args` resolves against. */
  stackVars: StackBuildVars;
  organizationId: string;
  projectId: string;
  imageRepository: string;
  registry: RegistryCredentialSource | null;
  /** Set when a remote BuildKit builds this service and pushes it itself. */
  pushTarget: ComposePushTarget | null;
  workDir: string;
  gitSha: string;
  /** The full commit being built, or null for an inline stack. */
  commitSha: string | null;
  cacheBuilder: string | null;
  sink: LogSink;
}): Promise<Result<string, BuildStepError>> {
  return Result.gen(async function* () {
    const { serviceName, build, imageRepository, registry, workDir, gitSha, cacheBuilder, sink } =
      args;
    const subdir = build.context.replace(/^\.\//, "").replace(/\/$/, "");
    const { pushTarget } = args;
    const repoBase =
      pushTarget?.imageRepository ?? `${imageRepository}-${serviceName}`.toLowerCase();
    // Cache namespaced by org/project (od-48w): no stack's service cache can
    // ever collide with another tenant's; `repoBase` keeps per-service dirs
    // distinct within this project.
    const cachePath =
      cacheBuilder && !pushTarget
        ? cachePathFor({
            organizationId: args.organizationId,
            projectId: args.projectId,
            imageRepository: repoBase,
          })
        : null;

    // Local and remote builds differ only in `output`, so the file's args and
    // what the log must hide are the same for both.
    const buildTo = (output: BuildOutput) => {
      const resolution = resolveDockerfileBuild({
        builder: "auto",
        dockerfilePath: build.dockerfile ?? null,
        workDir,
        sourceSubdir: subdir || null,
      });
      for (const w of resolution.warnings) sink.system(w);
      const own = resolveComposeBuildArgs(build, args.stackVars);
      for (const w of own.warnings) sink.system(w);
      if (resolution.kind === "dockerfile") {
        // Fail fast on unsupported instructions before docker runs.
        const dockerfile = readFileSync(resolution.dockerfilePath, "utf8");
        assertDockerfileValid(dockerfile, (m) => sink.system(m), "compose");
        return dockerfileBuild({
          workDir,
          sourceSubdir: subdir || null,
          dockerfilePath: resolution.dockerfilePath,
          contextDir: resolution.contextDir,
          relativePath: resolution.relativePath,
          imageRepository: repoBase,
          sha: gitSha,
          buildArgs: dockerfileArgs({ own, dockerfile, commitSha: args.commitSha, sink }),
          secrets: own.secrets,
          builderName: cacheBuilder,
          cachePath,
          output,
          sink,
        });
      }
      return railpackBuild({
        workDir,
        sourceSubdir: subdir || null,
        imageRepository: repoBase,
        sha: gitSha,
        config: null,
        builderName: cacheBuilder,
        cachePath,
        serviceEnv: railpackEnv(serviceName, own, sink),
        output,
        sink,
      });
    };
    const failed = (cause: unknown) => new BuildStepError({ step: `build:${serviceName}`, cause });

    if (pushTarget) {
      const pushed = yield* await Result.tryPromise({
        try: () =>
          buildAndPush({
            registry: pushTarget.registry,
            repository: repoBase,
            sink,
            build: buildTo,
          }),
        catch: failed,
      });
      return Result.ok(pinnedImage(pushed.shaTag, pushed.digest));
    }
    const image = yield* await Result.tryPromise({
      try: () => buildTo(LOAD_OUTPUT),
      catch: failed,
    });

    if (registry) {
      // Resolved immediately before the push: a GitHub-App-derived GHCR token
      // expires in about an hour, and a compose stack builds one service at a
      // time, so the last service may push long after the first.
      const credentials = yield* await Result.tryPromise({
        try: () => resolvePushCredentials(registry),
        catch: (cause) => new BuildStepError({ step: "resolve-registry", cause }),
      });
      yield* await Result.tryPromise({
        try: () => dockerPush({ tags: [image.shaTag, image.latestTag], credentials, sink }),
        catch: (cause) => new BuildStepError({ step: `push:${serviceName}`, cause }),
      });
    } else {
      sink.system(`local build; skipping push for ${image.shaTag}`);
    }

    return Result.ok(image.shaTag);
  });
}
