/**
 * What GitHub says about a reported push (./report-push.ts): is the commit on
 * the branch, what did it touch, and has the service moved past it already?
 */
import type { ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment } from "@otterdeploy/db/schema";
import { Result, TaggedError } from "better-result";
import { and, desc, eq, isNotNull, isNull, notInArray } from "drizzle-orm";

import type { PushedCommit } from "./push-deploys";
import type { RepoCloneBinding } from "./repo-binding";

import { type BranchHead, fetchBranchHead } from "./github-app-repos";
import { compareCommits } from "./github-compare";

export class CommitNotOnBranchError extends TaggedError("CommitNotOnBranchError")<{
  message: string;
}>() {
  constructor(commit: string, branch: string) {
    super({ message: `Commit ${commit} is not on branch ${branch}.` });
  }
}

/** The report may be right, but could not be acted on now. Worth a retry. */
export class PushNotAcceptedError extends TaggedError("PushNotAcceptedError")<{
  message: string;
}>() {
  constructor(reason: string) {
    super({
      message: `${reason}. Report this push again: anything already started is not started twice.`,
    });
  }
}

/** The parts of a report GitHub can vouch for. */
interface ReportedPush {
  branch: string;
  commit: string;
  before?: string;
}

export interface VerifiedCommit {
  commit: PushedCommit;
  /** The branch still points at it: nothing newer can have been deployed. */
  isHead: boolean;
}

/** Ask GitHub whether the commit is on the branch, and who made it. */
export async function verifyCommit(
  repo: RepoCloneBinding,
  input: ReportedPush,
): Promise<Result<VerifiedCommit, CommitNotOnBranchError | PushNotAcceptedError>> {
  const { branch, commit } = input;
  const { githubInstallationId: installationId, owner, repo: name } = repo;
  const lookup = (ref: string): Promise<Result<BranchHead, string>> =>
    Result.tryPromise({
      try: () => fetchBranchHead(installationId, owner, name, ref),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    });
  const verified = (isHead: boolean, details: BranchHead | null): VerifiedCommit => ({
    isHead,
    commit: {
      ref: `refs/heads/${branch}`,
      sha: commit,
      message: details?.message,
      authorName: details?.authorName,
      authorAvatar: details?.authorAvatar,
    },
  });

  const head = await lookup(branch);
  if (head.isErr()) {
    return Result.err(new PushNotAcceptedError(`Could not read branch ${branch}: ${head.error}`));
  }
  if (head.value.sha === commit) return Result.ok(verified(true, head.value));

  // The branch has moved on since, or the commit was never on it.
  const compared = await compareCommits({
    installationId,
    owner,
    repo: name,
    base: commit,
    head: head.value.sha,
  });
  if (compared.isErr()) {
    return Result.err(
      new PushNotAcceptedError(
        `Could not check that the commit is on ${branch}: ${compared.error}`,
      ),
    );
  }
  if (compared.value?.status !== "ahead") {
    return Result.err(new CommitNotOnBranchError(commit, branch));
  }
  return Result.ok(verified(false, (await lookup(commit)).unwrapOr(null)));
}

/** Paths this push touched, for watch patterns. Empty means unknown, which
 *  rebuilds everything that follows the branch: the webhook's rule too. */
export async function changedPaths(repo: RepoCloneBinding, input: ReportedPush): Promise<string[]> {
  // All zeroes is git's "there was no commit before": a new branch.
  if (!input.before || /^0+$/.test(input.before)) return [];
  const compared = await compareCommits({
    installationId: repo.githubInstallationId,
    owner: repo.owner,
    repo: repo.repo,
    base: input.before,
    head: input.commit,
  });
  return compared.unwrapOr(null)?.files ?? [];
}

/** The commit the service last deployed (or is deploying), if any. */
export async function lastDeployedSha(
  resourceId: ResourceId,
  /** Read inside a transaction that holds the service's row lock. */
  reader: Pick<typeof db, "select"> = db,
): Promise<string | null> {
  const [row] = await reader
    .select({ sha: deployment.gitSha })
    .from(deployment)
    .where(
      and(
        eq(deployment.resourceId, resourceId),
        isNotNull(deployment.gitSha),
        isNull(deployment.previewId),
        notInArray(deployment.status, ["failed", "cancelled"]),
      ),
    )
    .orderBy(desc(deployment.createdAt))
    .limit(1);
  return row?.sha ?? null;
}

/**
 * Is `deployed` a newer commit of the branch than `commit`? Reports can arrive
 * out of order: two pushes in quick succession, a CI job re-run a day later.
 * Deploying the older one then would quietly undo the newer.
 */
export async function isNewer(
  repo: RepoCloneBinding,
  deployed: string | null,
  commit: string,
): Promise<Result<boolean, PushNotAcceptedError>> {
  if (deployed === null || deployed === commit) return Result.ok(false);
  const compared = await compareCommits({
    installationId: repo.githubInstallationId,
    owner: repo.owner,
    repo: repo.repo,
    base: commit,
    head: deployed,
  });
  return compared
    .map((comparison) => comparison?.status === "ahead")
    .mapError(
      (reason) =>
        new PushNotAcceptedError(`Could not compare the commit with what is deployed: ${reason}`),
    );
}
