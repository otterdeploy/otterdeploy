import type { GitRepoId, OrganizationId, ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment } from "@otterdeploy/db/schema/project";
import { triggerDeploy } from "@otterdeploy/jobs";
/**
 * Hand a git-sourced compose stack to the build worker. Kept out of the oRPC
 * handlers (`index.ts`) because it's a distinct concern: resolve the branch
 * head, open a deployment, and enqueue. The builder then clones, builds any
 * `build:` services, fetches + persists the compose file, and deploys.
 */
import { Result } from "better-result";
import { createHash } from "node:crypto";

import type { BranchHead } from "../../git/github-app";

import { resolveRepoCloneBinding } from "../../git/repo-binding";
import { resolveBranchHead } from "../../git/repo-host";
import { resolveBuildLane } from "../../lib/build-target";
import { parseGitHubUrl } from "./util";

/**
 * Enqueue a build for a git-sourced stack: resolve the branch head SHA (unless
 * the caller pre-resolved it for fail-fast), open a pending deployment row, and
 * trigger the build. Shared by git-create and git-redeploy so a git stack
 * ALWAYS deploys through the builder, never off stale/absent persisted content
 * (a direct `deployCompose` on an unbuilt git stack would throw on empty
 * content).
 */
export async function enqueueComposeBuild(input: {
  /** The caller's org: a bound repo must belong to it. */
  organizationId: OrganizationId;
  projectId: ProjectId;
  resourceId: ResourceId;
  gitRepoUrl: string;
  /** Full ref, e.g. `refs/heads/main`. */
  gitRef: string;
  /** The compose row's bound repo id, if any. Drives AUTHENTICATED head-SHA
   *  resolution (private repos) and is the deploy job's correlation id (falls
   *  back to the stack resource id). Null for legacy public-URL stacks. */
  gitRepoId: GitRepoId | null;
  reason: "create" | "redeploy";
  /** Pre-resolved head commit (create resolves it before inserting the row, to
   *  fail fast on a bad branch); omitted on redeploy so we resolve it here. */
  head?: BranchHead;
}): Promise<Result<{ sha: string }, string>> {
  let head = input.head;
  if (!head) {
    const branch = input.gitRef.replace(/^refs\/heads\//, "") || "main";
    // Bound repo → resolve owner/repo + installation so PRIVATE repos resolve
    // their head SHA authenticated; legacy public URL → anonymous.
    const boundRepoId = input.gitRepoId;
    if (boundRepoId) {
      const bound = await Result.tryPromise({
        try: () => resolveRepoCloneBinding(boundRepoId, input.organizationId),
        catch: (e) => (e instanceof Error ? e.message : String(e)),
      });
      if (bound.isErr()) return Result.err(bound.error);
      const headRes = await Result.tryPromise({
        try: () =>
          resolveBranchHead(
            bound.value.githubInstallationId,
            bound.value.owner,
            bound.value.repo,
            branch,
          ),
        catch: (e) => (e instanceof Error ? e.message : String(e)),
      });
      if (headRes.isErr()) {
        return Result.err(
          `Couldn't resolve ${branch} on ${bound.value.fullName}: ${headRes.error}`,
        );
      }
      head = headRes.value;
    } else {
      const gh = parseGitHubUrl(input.gitRepoUrl);
      if (!gh) return Result.err(`Not a cloneable GitHub URL: ${input.gitRepoUrl}`);
      const headRes = await Result.tryPromise({
        try: () => resolveBranchHead(null, gh.owner, gh.repo, branch),
        catch: (e) => (e instanceof Error ? e.message : String(e)),
      });
      if (headRes.isErr()) {
        return Result.err(`Couldn't resolve ${branch} on ${gh.owner}/${gh.repo}: ${headRes.error}`);
      }
      head = headRes.value;
    }
  }
  const sha = head.sha;

  const [dep] = await db
    .insert(deployment)
    .values({
      resourceId: input.resourceId,
      image: `pending:${sha.slice(0, 12)}`,
      reason: input.reason,
      status: "pending",
      gitSha: sha,
      gitRef: input.gitRef,
      // Same provenance a push deploy carries, so a stack's card names the
      // commit and its author instead of a bare "Initial deploy".
      gitCommitMessage: head.message,
      gitCommitAuthor: head.authorName,
      gitCommitAuthorAvatar: head.authorAvatar,
    })
    .returning({ id: deployment.id });

  await triggerDeploy(
    {
      projectId: input.projectId,
      gitRepoId: input.gitRepoId ?? input.resourceId,
      ref: input.gitRef,
      sha,
      deploymentIds: [dep?.id ?? ""],
    },
    undefined,
    // Route to the project's build server lane, if it has a dedicated one.
    await resolveBuildLane(input.projectId, input.resourceId),
  );
  return Result.ok({ sha });
}

/**
 * Enqueue a build for an INLINE stack whose compose file has `build:` services.
 * There is no repo: the builder materializes the stack's stored file tree and
 * builds each context from it. The deployment's "sha" is a content hash of the
 * compose file (stable per content, tags the built images), ref is the literal
 * `inline` sentinel.
 */
export async function enqueueInlineComposeBuild(input: {
  projectId: ProjectId;
  resourceId: ResourceId;
  composeContent: string;
  reason: "create" | "redeploy";
}): Promise<Result<{ sha: string }, string>> {
  const sha = createHash("sha256").update(input.composeContent).digest("hex").slice(0, 40);

  const [dep] = await db
    .insert(deployment)
    .values({
      resourceId: input.resourceId,
      image: `pending:${sha.slice(0, 12)}`,
      reason: input.reason,
      status: "pending",
      gitSha: sha,
      gitRef: "inline",
    })
    .returning({ id: deployment.id });

  await triggerDeploy(
    {
      projectId: input.projectId,
      // Correlation-only (no repo): the builder loads everything off the row.
      gitRepoId: input.resourceId,
      ref: "inline",
      sha,
      deploymentIds: [dep?.id ?? ""],
    },
    undefined,
    await resolveBuildLane(input.projectId, input.resourceId),
  );
  return Result.ok({ sha });
}
