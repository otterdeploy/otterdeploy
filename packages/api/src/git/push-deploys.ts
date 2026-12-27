/**
 * What a pushed commit starts: which services follow the branch, and a build
 * for each of them.
 *
 * Shared by the two ways a push becomes known, so they cannot drift apart: the
 * GitHub webhook (./handle-push.ts) and a CI job reporting it over the API
 * (./report-push.ts), for an install GitHub cannot reach.
 */

import type { BuildConfig } from "@otterdeploy/shared/build-config";
import type { DeploymentId, GitRepoId, ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { gitRepo, resource, serviceResource } from "@otterdeploy/db/schema";
import { triggerDeploy } from "@otterdeploy/jobs";
import { Result } from "better-result";
import { and, eq, isNull, or } from "drizzle-orm";

import { groupDeploymentsByLane } from "../lib/build-target";
import { markDeploymentFailed } from "../routers/project/deployments";
import { emitDeployStarted } from "../routers/project/deployments-emit";
import { detectAndPersistFramework } from "../routers/project/manifest-apply-git";

/** The commit a build is for, and who made it. */
export interface PushedCommit {
  /** Fully qualified, e.g. `refs/heads/main`. */
  ref: string;
  sha: string;
  message?: string | null;
  authorName?: string | null;
  authorAvatar?: string | null;
}

interface BranchFollower {
  resourceId: ResourceId;
  projectId: ProjectId;
  buildConfig: BuildConfig | null;
}

/**
 * The git services bound to this (repo, branch), in any project.
 *
 * Repo binding lives on the SERVICE: a push fans out to exactly the services
 * bound to it, and NOT every service in a project. A service with a null
 * branch tracks the repo's default branch. Compose member services (stackId
 * set) reconcile via their stack, not here.
 */
export function branchFollowers(
  repo: Pick<typeof gitRepo.$inferSelect, "id" | "defaultBranch">,
  branch: string,
): Promise<BranchFollower[]> {
  return db
    .select({
      resourceId: resource.id,
      projectId: resource.projectId,
      buildConfig: serviceResource.buildConfig,
    })
    .from(serviceResource)
    .innerJoin(resource, eq(resource.id, serviceResource.resourceId))
    .where(
      and(
        eq(serviceResource.gitRepoId, repo.id),
        eq(resource.type, "service"),
        isNull(serviceResource.stackId),
        branch === repo.defaultBranch
          ? or(eq(serviceResource.branch, branch), isNull(serviceResource.branch))
          : eq(serviceResource.branch, branch),
      ),
    );
}

/** A pending deployment row that needs a build. */
export interface PendingBuild {
  id: DeploymentId;
  resourceId: ResourceId;
}

/**
 * Queue the builds of one project's just-inserted deployment rows: announce
 * them, refresh the framework mark, and enqueue one job per build lane.
 * Returns why they could not be queued, after marking them failed, or null.
 */
export async function queuePushBuilds(input: {
  projectId: ProjectId;
  gitRepoId: GitRepoId;
  commit: PushedCommit;
  builds: readonly PendingBuild[];
}): Promise<string | null> {
  const { projectId, gitRepoId, commit, builds } = input;
  for (const build of builds) {
    await emitDeployStarted({
      deploymentId: build.id,
      resourceId: build.resourceId,
      reason: "git-push",
    });
    // Refresh the framework brand mark on push too (best-effort, non-blocking).
    // Matches the UI Deploy path so a push updates the icon without waiting
    // for a successful build.
    void detectAndPersistFramework(gitRepoId, build.resourceId).catch(() => undefined);
  }

  // Route to the project's build server lane, if it has a dedicated one.
  // One push can touch several services, and with per-service build servers
  // they no longer all belong on the same queue: enqueue once per lane so an
  // override is honoured instead of being swallowed by the first service's.
  const laneGroups = await groupDeploymentsByLane(
    projectId,
    builds.map((build) => ({ deploymentId: build.id, resourceId: build.resourceId })),
  );
  // Same insert-then-enqueue hazard as enqueueGitBuild: if the queue is down
  // the rows just inserted would strand as `pending` forever (no job ever
  // owns them). Mark them failed so the UI + notifications say what happened.
  const enqueued = await Result.tryPromise({
    try: async () => {
      for (const [lane, deploymentIds] of laneGroups) {
        await triggerDeploy(
          {
            projectId,
            gitRepoId,
            ref: commit.ref,
            sha: commit.sha,
            commitMessage: commit.message ?? undefined,
            commitAuthor: commit.authorName ?? undefined,
            deploymentIds,
          },
          undefined,
          lane,
        );
      }
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  if (enqueued.isOk()) return null;
  const message = `could not queue the build (is Redis/the builder running?): ${enqueued.error}`;
  for (const build of builds) {
    await markDeploymentFailed(build.id, message).catch(() => undefined);
  }
  return message;
}

/** The deployment row one service gets for a pushed commit. */
export function pushDeploymentRow(resourceId: ResourceId, commit: PushedCommit) {
  return {
    resourceId,
    // Image is rewritten by the build worker once it knows the
    // registry tag. Placeholder so the NOT NULL holds.
    image: `pending:${commit.sha.slice(0, 12)}`,
    reason: "git-push" as const,
    status: "pending" as const,
    gitSha: commit.sha,
    gitRef: commit.ref,
    gitCommitMessage: commit.message,
    gitCommitAuthor: commit.authorName,
    gitCommitAuthorAvatar: commit.authorAvatar ?? null,
  };
}
