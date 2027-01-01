/**
 * The questions a deploy asks about a repository, put to the host it is on.
 *
 * `installationId` decides: a `gitlab:` key goes to that connection's GitLab,
 * anything else (GitHub's numeric id, or null for a public repository) goes to
 * GitHub exactly as before. Callers keep passing what ./repo-binding.ts gave
 * them and never branch on the provider themselves.
 */
import { Result } from "better-result";

import { type BranchHead, fetchBranchHead as githubBranchHead } from "./github-app";
import { compareCommits as compareOnGithub } from "./github-compare";
import { isGitlabInstallation } from "./gitlab-ids";
import { gitlabBranchHead, gitlabChangedFiles, gitlabRelation } from "./gitlab-repo";

/** The commit `ref` (a branch, a tag, a commit id) names. Throws when it
 *  cannot be told, like the GitHub lookup it stands in front of. */
export async function resolveBranchHead(
  installationId: string | null,
  owner: string,
  repo: string,
  ref: string,
): Promise<BranchHead> {
  if (!isGitlabInstallation(installationId)) {
    return githubBranchHead(installationId, owner, repo, ref);
  }
  const head = await gitlabBranchHead(installationId, `${owner}/${repo}`, ref);
  if (head.isErr()) throw head.error;
  return head.value;
}

interface CommitPair {
  installationId: string | null;
  owner: string;
  repo: string;
  base: string;
  head: string;
}

/** Is `base` an ancestor of `head`? Null when the host does not know one of
 *  them; an error when it could not be asked. */
export async function isAncestor(input: CommitPair): Promise<Result<boolean | null, string>> {
  const { installationId, owner, repo, base, head } = input;
  const compared = isGitlabInstallation(installationId)
    ? (await gitlabRelation(installationId, `${owner}/${repo}`, base, head)).mapError(
        (error) => error.message,
      )
    : (await compareOnGithub(input)).map((comparison) => comparison?.status ?? null);
  return compared.map((status) => (status === null ? null : status === "ahead"));
}

/** Paths changed from `base` to `head`, or null when that is not certain. */
export async function changedFiles(input: CommitPair): Promise<string[] | null> {
  const { installationId, owner, repo, base, head } = input;
  if (isGitlabInstallation(installationId)) {
    return gitlabChangedFiles(installationId, `${owner}/${repo}`, base, head);
  }
  return (await compareOnGithub(input)).unwrapOr(null)?.files ?? null;
}
