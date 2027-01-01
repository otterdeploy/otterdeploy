/**
 * A push, reported by a CI job instead of GitHub's webhook.
 *
 * Deploy on push needs GitHub to reach the control plane. One that is only
 * reachable on a private network never hears about a push, but a CI runner on
 * that network can tell it. From there it is the webhook's own path: the same
 * services, watch patterns and build lanes (./push-deploys.ts), for the exact
 * commit.
 *
 * What differs is trust. GitHub signs its deliveries; this caller only holds
 * an API key, so nothing it says is taken as given:
 *
 *   - It reaches only services in its own organization, and only in the
 *     projects its key was made for.
 *   - The repository's host (GitHub, or the connected GitLab) is asked whether
 *     the commit is on the branch. When it cannot be asked, nothing is built.
 *   - Repeating a report starts nothing new, and a report that arrives after a
 *     newer commit was deployed does not take the service back to an old one.
 */

import type {
  DeploymentId,
  GitRepoId,
  OrganizationId,
  ProjectId,
  ResourceId,
} from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment, gitRepo, project, resource, serviceResource } from "@otterdeploy/db/schema";
import { idSchema } from "@otterdeploy/shared/id";
import { Result, TaggedError } from "better-result";
import { and, eq, inArray, isNull, like, ne, not, sql } from "drizzle-orm";

import { GITLAB_KEY_PREFIX } from "./gitlab-ids";
import {
  branchFollowers,
  type PendingBuild,
  type PushedCommit,
  pushDeploymentRow,
  queuePushBuilds,
} from "./push-deploys";
import { type RepoCloneBinding, resolveRepoCloneBinding } from "./repo-binding";
import {
  changedPaths,
  CommitNotOnBranchError,
  isNewer,
  lastDeployedSha,
  PushNotAcceptedError,
  type VerifiedCommit,
  verifyCommit,
} from "./verify-push";
import { matchesWatchPatterns } from "./watch-match";

/** No service this caller may deploy builds from that repository. */
class RepositoryNotFollowedError extends TaggedError("RepositoryNotFollowedError")<{
  message: string;
}>() {
  constructor({ repository, host }: Pick<ReportPushInput, "repository" | "host">) {
    const named = host ? `${host}/${repository}` : repository;
    const hint = host ? "" : ' A GitLab repository has to be reported with its "host".';
    super({ message: `No service this key may deploy builds from ${named}.${hint}` });
  }
}

type ReportPushError = RepositoryNotFollowedError | CommitNotOnBranchError | PushNotAcceptedError;

/**
 * What a report did for one service:
 *   - `deploying`: a build of this commit was started
 *   - `duplicate`: this commit was already deployed or is being built
 *   - `outdated`: a newer commit of the branch was deployed already
 *   - `unchanged`: nothing the service watches was touched
 */
type PushOutcome = "deploying" | "duplicate" | "outdated" | "unchanged";

interface ReportedService {
  project: string;
  service: string;
  outcome: PushOutcome;
  deploymentId: DeploymentId | null;
}

interface ReportPushInput {
  organizationId: OrganizationId;
  /** The projects the caller is confined to, or null for the organization. */
  projectIds: readonly string[] | null;
  /** `owner/name`, or a GitLab project's `group/…/name`. */
  repository: string;
  /** Where it is hosted, e.g. `git.example.com`. Without it a report means
   *  what it meant before GitLab could be connected, and never a GitLab
   *  repository: the same name can exist on both. */
  host?: string;
  branch: string;
  /** Full commit id. */
  commit: string;
  /** What the branch pointed at before this push, when the caller knows. */
  before?: string;
}

/** Confines a query to the caller's projects. Null confines nothing; an id
 *  that is not a project's matches nothing. */
function withinProjects(projectIds: readonly string[] | null) {
  if (projectIds === null) return undefined;
  const ids = projectIds.flatMap((id) => idSchema.project.safeParse(id).data ?? []);
  return inArray(project.id, ids);
}

/** Which host's repositories a report is about. A GitLab only ever answers for
 *  the repositories connected through it, and everything else is GitHub's, so
 *  naming any other host matches nothing. */
function onReportedHost(host: string | undefined) {
  const gitlab = like(gitRepo.providerRepoId, `${GITLAB_KEY_PREFIX}%`);
  if (host === undefined) return not(gitlab);
  const sameHost = eq(sql`lower(split_part(${gitRepo.cloneUrl}, '/', 3))`, host.toLowerCase());
  return host.toLowerCase() === "github.com" ? and(not(gitlab), sameHost) : and(gitlab, sameHost);
}

/** The repo rows this caller has a service on. One name can have two rows: the
 *  GitHub App's, and one connected by its public URL. */
async function followedRepos(input: ReportPushInput) {
  return db
    .selectDistinct({ id: gitRepo.id, defaultBranch: gitRepo.defaultBranch })
    .from(gitRepo)
    .innerJoin(serviceResource, eq(serviceResource.gitRepoId, gitRepo.id))
    .innerJoin(resource, eq(resource.id, serviceResource.resourceId))
    .innerJoin(project, eq(project.id, resource.projectId))
    .where(
      and(
        eq(sql`lower(${gitRepo.fullName})`, input.repository.toLowerCase()),
        onReportedHost(input.host),
        eq(project.organizationId, input.organizationId),
        withinProjects(input.projectIds),
      ),
    );
}

interface Follower {
  resourceId: ResourceId;
  projectId: ProjectId;
  watchPatterns: string[] | null | undefined;
  service: string;
  project: string;
}

/** The branch's services, narrowed to this caller's organization and projects:
 *  a public repo's row is shared by every organization that builds from it. */
async function ownFollowers(
  repo: { id: GitRepoId; defaultBranch: string },
  input: ReportPushInput,
): Promise<Follower[]> {
  const followers = await branchFollowers(repo, input.branch);
  if (followers.length === 0) return [];
  const named = await db
    .select({ id: resource.id, service: resource.name, project: project.slug })
    .from(resource)
    .innerJoin(project, eq(project.id, resource.projectId))
    .where(
      and(
        inArray(
          resource.id,
          followers.map((f) => f.resourceId),
        ),
        eq(project.organizationId, input.organizationId),
        withinProjects(input.projectIds),
      ),
    );
  const names = new Map(named.map((row) => [row.id, row]));
  return followers.flatMap((f) => {
    const name = names.get(f.resourceId);
    if (!name) return [];
    const { resourceId, projectId } = f;
    const watchPatterns = f.buildConfig?.watchPatterns;
    return [{ resourceId, projectId, watchPatterns, service: name.service, project: name.project }];
  });
}

type Claim = { kind: "claimed"; id: DeploymentId; fresh: boolean } | { kind: "moved" };

/**
 * This service's deployment of the commit: the one it already has, or a new
 * pending row. Decided under the service's row lock, so two reports of one
 * push that arrive together make one build. `moved` when another commit was
 * deployed since `seen` was read, so whether this one is still wanted has to
 * be decided again.
 *
 * A failed one does not count: re-running the CI job is how someone retries
 * it. A cancelled one does, because somebody stopped it on purpose.
 */
async function claimPush(
  resourceId: ResourceId,
  commit: PushedCommit,
  seen: string | null,
): Promise<Claim> {
  return db.transaction(async (tx): Promise<Claim> => {
    await tx
      .select({ id: resource.id })
      .from(resource)
      .where(eq(resource.id, resourceId))
      .for("no key update");
    const [existing] = await tx
      .select({ id: deployment.id })
      .from(deployment)
      .where(
        and(
          eq(deployment.resourceId, resourceId),
          eq(deployment.gitSha, commit.sha),
          isNull(deployment.previewId),
          ne(deployment.status, "failed"),
        ),
      )
      .limit(1);
    if (existing) return { kind: "claimed", id: existing.id, fresh: false };
    if ((await lastDeployedSha(resourceId, tx)) !== seen) return { kind: "moved" };
    const [row] = await tx
      .insert(deployment)
      .values(pushDeploymentRow(resourceId, commit))
      .returning({ id: deployment.id });
    if (!row) throw new Error(`deployment insert for ${resourceId} returned no row`);
    return { kind: "claimed", id: row.id, fresh: true };
  });
}

interface Decision {
  outcome: PushOutcome;
  deploymentId: DeploymentId | null;
}

/** Several commits can land while one report is being checked; past this many
 *  the caller is asked to come back rather than chased around. */
const MAX_CLAIM_ATTEMPTS = 4;

/** Give one service this commit, unless it has it or something newer. */
async function decide(
  repo: RepoCloneBinding,
  resourceId: ResourceId,
  verified: VerifiedCommit,
  /** What was deployed before the branch was read. */
  before: string | null,
): Promise<Result<Decision, PushNotAcceptedError>> {
  let seen = before;
  // The head of the branch is newer than anything deployed before it was read.
  let wanted = verified.isHead;
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    if (!wanted) {
      const newer = await isNewer(repo, seen, verified.commit.sha);
      if (newer.isErr()) return Result.err(newer.error);
      if (newer.value) return Result.ok({ outcome: "outdated", deploymentId: null });
    }
    const claim = await claimPush(resourceId, verified.commit, seen);
    if (claim.kind === "claimed") {
      return Result.ok({
        outcome: claim.fresh ? "deploying" : "duplicate",
        deploymentId: claim.id,
      });
    }
    seen = await lastDeployedSha(resourceId);
    wanted = false;
  }
  return Result.err(new PushNotAcceptedError("Other commits kept being deployed meanwhile"));
}

/**
 * Decide and start one repo row's services. A row that was claimed is always
 * queued, whatever happens to the services after it: nothing else would ever
 * pick it up.
 */
async function deployFollowers(
  repo: RepoCloneBinding,
  followers: readonly Follower[],
  input: ReportPushInput,
): Promise<Result<ReportedService[], CommitNotOnBranchError | PushNotAcceptedError>> {
  const before = new Map<ResourceId, string | null>();
  for (const { resourceId } of followers) before.set(resourceId, await lastDeployedSha(resourceId));

  const verified = await verifyCommit(repo, input);
  if (verified.isErr()) return Result.err(verified.error);
  const paths = await changedPaths(repo, input);

  const reported: ReportedService[] = [];
  const builds = new Map<ProjectId, PendingBuild[]>();
  let problem: PushNotAcceptedError | null = null;
  for (const { resourceId, projectId, watchPatterns, ...names } of followers) {
    if (!matchesWatchPatterns(paths, watchPatterns)) {
      reported.push({ ...names, outcome: "unchanged", deploymentId: null });
      continue;
    }
    const seen = before.get(resourceId) ?? null;
    const decided = await decide(repo, resourceId, verified.value, seen);
    if (decided.isErr()) {
      problem ??= decided.error;
      continue;
    }
    const { outcome, deploymentId } = decided.value;
    reported.push({ ...names, outcome, deploymentId });
    if (outcome !== "deploying" || !deploymentId) continue;
    builds.set(projectId, [...(builds.get(projectId) ?? []), { id: deploymentId, resourceId }]);
  }

  const { commit } = verified.value;
  for (const [projectId, pending] of builds) {
    const gitRepoId = repo.gitRepoId;
    const failed = await queuePushBuilds({ projectId, gitRepoId, commit, builds: pending });
    if (failed) problem ??= new PushNotAcceptedError(failed);
  }
  return problem ? Result.err(problem) : Result.ok(reported);
}

export async function reportPush(
  input: ReportPushInput,
): Promise<Result<ReportedService[], ReportPushError>> {
  return Result.gen(async function* () {
    const repos = await followedRepos(input);
    if (repos.length === 0) return Result.err(new RepositoryNotFollowedError(input));
    const reported: ReportedService[] = [];
    for (const row of repos) {
      const followers = await ownFollowers(row, input);
      // A branch nothing follows is an ordinary push, not a mistake.
      if (followers.length === 0) continue;
      const repo = yield* await Result.tryPromise({
        try: () => resolveRepoCloneBinding(row.id, input.organizationId),
        catch: (cause) =>
          new PushNotAcceptedError(cause instanceof Error ? cause.message : String(cause)),
      });
      reported.push(...(yield* await deployFollowers(repo, followers, input)));
    }
    return Result.ok(reported);
  });
}
