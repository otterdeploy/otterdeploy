/**
 * `push` webhook. The load-bearing event. Looks up projects bound to the
 * repo whose productionBranch matches the pushed ref, inserts pending
 * Deployment rows for every service resource in each matched project,
 * then enqueues a `deploy.triggered` job per project.
 *
 * Build pipeline that consumes those Deployment rows lands in Phase 3.
 */

import type { GitRepoId, ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment, gitRepo } from "@otterdeploy/db/schema";
import { eq } from "drizzle-orm";
import { log } from "evlog";

import type { GithubWebhookResult, PushEvent } from "./types";

import {
  branchFollowers,
  type PushedCommit,
  pushDeploymentRow,
  queuePushBuilds,
} from "./push-deploys";
import { changedPathsFromPush, matchesWatchPatterns } from "./watch-match";

export async function handlePush(ev: PushEvent, deliveryId: string): Promise<GithubWebhookResult> {
  if (ev.deleted) {
    return {
      kind: "push",
      ref: ev.ref,
      sha: ev.after,
      deploymentsCreated: 0,
      projectsTouched: 0,
    };
  }

  const providerRepoId = String(ev.repository.node_id ?? ev.repository.id);
  const [repo] = await db
    .select()
    .from(gitRepo)
    .where(eq(gitRepo.providerRepoId, providerRepoId))
    .limit(1);
  if (!repo) {
    log.info({
      github: {
        event: "push",
        deliveryId,
        repo: ev.repository.full_name,
        ref: ev.ref,
      },
      msg: "push for unknown repo, not bound to any project",
    });
    return {
      kind: "push",
      ref: ev.ref,
      sha: ev.after,
      deploymentsCreated: 0,
      projectsTouched: 0,
    };
  }

  // `refs/heads/main` → `main`.
  const branch = ev.ref.startsWith("refs/heads/") ? ev.ref.slice("refs/heads/".length) : ev.ref;

  const candidates = await branchFollowers(repo, branch);

  if (candidates.length === 0) {
    return { kind: "push", ref: ev.ref, sha: ev.after, deploymentsCreated: 0, projectsTouched: 0 };
  }

  // Globs are matched against the paths this push touched. Computed once.
  // It's the same set for every candidate service.
  const changedPaths = changedPathsFromPush(ev);

  // Watch-pattern filter (unset patterns / unknown change set → rebuild), then
  // group survivors by project so each project gets one triggerDeploy carrying
  // all of its affected services.
  const byProject = new Map<ProjectId, ResourceId[]>();
  for (const c of candidates) {
    if (!matchesWatchPatterns(changedPaths, c.buildConfig?.watchPatterns)) continue;
    const list = byProject.get(c.projectId) ?? [];
    list.push(c.resourceId);
    byProject.set(c.projectId, list);
  }

  const deploymentsCreated = await fanOutDeploys(byProject, repo.id, ev);

  return {
    kind: "push",
    ref: ev.ref,
    sha: ev.after,
    deploymentsCreated,
    projectsTouched: byProject.size,
  };
}

/**
 * Insert pending deployment rows for each matched service and queue their
 * builds, one project at a time. Returns the number of deployments created.
 */
async function fanOutDeploys(
  byProject: Map<ProjectId, ResourceId[]>,
  gitRepoId: GitRepoId,
  ev: PushEvent,
): Promise<number> {
  const commit: PushedCommit = {
    ref: ev.ref,
    sha: ev.after,
    message: ev.head_commit?.message,
    authorName: ev.head_commit?.author?.name,
    authorAvatar: ev.sender?.avatar_url,
  };
  let created = 0;
  for (const [projectId, resourceIds] of byProject) {
    const builds = await db
      .insert(deployment)
      .values(resourceIds.map((resourceId) => pushDeploymentRow(resourceId, commit)))
      .returning({ id: deployment.id, resourceId: deployment.resourceId });
    created += builds.length;
    await queuePushBuilds({ projectId, gitRepoId, commit, builds });
  }
  return created;
}
