/**
 * Where a service build's code comes from: a git clone at the pinned commit,
 * or the tarball the CLI staged. Both end as a populated work dir plus the tag
 * its image gets, and everything after that is source-agnostic.
 */
import type { DeploymentId } from "@otterdeploy/shared/id";

import { Result } from "better-result";

import type { PipelineContext } from "./load";
import type { LogSink } from "./log-stream";

import { cloneRepoAtSha } from "./clone";
import { resolveCloneLogin } from "./clone-login";
import { type BuildStepError, InvalidDeploymentError } from "./errors";
import { extractTarballToWorkDir } from "./extract";
import { step } from "./pipeline-steps";

export interface BuildSource {
  workDir: string;
  /** True when `workDir` is under the data folder and outlives this process. */
  persistent: boolean;
  /** The immutable tag of the image built from it. */
  tag: string;
  /** The full commit, or null for an uploaded source. */
  commitSha: string | null;
}

export function acquireSource(input: {
  ctx: PipelineContext;
  deploymentId: DeploymentId;
  sink: LogSink;
}): Promise<Result<BuildSource, BuildStepError | InvalidDeploymentError>> {
  const { ctx, deploymentId, sink } = input;
  return Result.gen(async function* () {
    if (ctx.service.source === "upload") {
      const extracted = yield* await step("extract", () =>
        extractTarballToWorkDir({ projectId: ctx.project.id, deploymentId, sink }),
      );
      // No commit sha for an uploaded source: tag the image by the unique
      // deployment id instead.
      return Result.ok({ ...extracted, tag: deploymentId, commitSha: null });
    }

    const { gitSha, gitRef } = ctx.deployment;
    if (!gitSha || !gitRef || !ctx.repo) {
      return Result.err(new InvalidDeploymentError(deploymentId));
    }
    const repo = ctx.repo;

    // Public-URL bindings carry no installationId. Clone over anonymous HTTPS.
    // Installation-backed bindings log in. Use the id resolved in load.ts, NOT
    // repo.installationId, which is the internal git_installation.id FK the
    // token API can't resolve.
    const login = yield* await resolveCloneLogin(ctx.githubInstallationId, repo.isPrivate);

    const cloned = yield* await step("clone", () =>
      cloneRepoAtSha({
        cloneUrl: repo.cloneUrl,
        ref: gitRef,
        sha: gitSha,
        projectId: ctx.project.id,
        deploymentId,
        ...login,
        sink,
      }),
    );
    return Result.ok({ ...cloned, tag: gitSha, commitSha: gitSha });
  });
}
