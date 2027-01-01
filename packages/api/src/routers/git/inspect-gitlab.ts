/**
 * Repo inspection (see inspect.ts) for a repository on a connected GitLab.
 *
 * The tree and the files are read with git, like a public repository's: one
 * shallow clone without file contents, instead of the many pages GitLab's tree
 * endpoint answers a large repository in. Only the login differs
 * (../../git/git-access.ts). Branches come from the API.
 */
import { Result } from "better-result";
import * as z from "zod";

import type { RepoBinding } from "./inspect-binding";
import type { TreeSnapshot } from "./inspect-github";

import { type FileRead, gitReadFile, type GitRemote, gitTreeEntries } from "../../git/git-snapshot";
import { GitlabError, gitlabList } from "../../git/gitlab-api";
import { gitlabGitAccess } from "../../git/gitlab-clone";
import { loadGitlabConnection } from "../../git/gitlab-connection";
import { isGitlabInstallation } from "../../git/gitlab-ids";
import { gitlabBranchHead } from "../../git/gitlab-repo";

export type GitlabBinding = RepoBinding & { installationGithubId: string };

export function isGitlabBinding(binding: RepoBinding): binding is GitlabBinding {
  return isGitlabInstallation(binding.installationGithubId);
}

async function remoteOf(binding: GitlabBinding): Promise<Result<GitRemote, GitlabError>> {
  const access = await gitlabGitAccess(binding.installationGithubId);
  return access.map(({ env }) => ({
    url: binding.cloneUrl,
    // One connection never reads the copy another one fetched.
    scope: binding.installationGithubId,
    env,
  }));
}

export async function gitlabTree(
  binding: GitlabBinding,
  expiresAt: number,
): Promise<Result<TreeSnapshot, GitlabError>> {
  const remote = await remoteOf(binding);
  if (remote.isErr()) return Result.err(remote.error);
  const entries = await gitTreeEntries(remote.value, binding.ref);
  if (!entries) {
    // git only says that it failed. The API says why: no such branch, or a
    // token that stopped working.
    const head = await gitlabBranchHead(
      binding.installationGithubId,
      `${binding.owner}/${binding.repo}`,
      binding.ref,
    );
    return Result.err(
      head.isErr()
        ? head.error
        : new GitlabError(
            "unavailable",
            "git could not read this repository from GitLab. Check that the access token has read_repository.",
          ),
    );
  }
  return Result.ok({
    paths: entries.map((e) => e.path).sort((a, b) => a.localeCompare(b)),
    pathTypes: new Map(entries.map((e) => [e.path, e.type])),
    expiresAt,
  });
}

/** One file, with "missing" for every reason it could not be read: the tree
 *  was read first, and reported what is wrong. */
export async function gitlabFile(binding: GitlabBinding, path: string): Promise<FileRead> {
  const remote = await remoteOf(binding);
  if (remote.isErr()) return { status: "missing" };
  return gitReadFile(remote.value, binding.ref, path);
}

/** Cap branch pagination, as for GitHub: 5 pages × 100. */
const BRANCH_PAGE_CAP = 5;

export async function gitlabBranches(
  binding: GitlabBinding,
): Promise<Result<string[], GitlabError>> {
  const connection = await loadGitlabConnection(binding.installationGithubId);
  if (connection.isErr()) return Result.err(connection.error);
  const project = encodeURIComponent(`${binding.owner}/${binding.repo}`);
  const branches = await gitlabList(
    connection.value,
    `/projects/${project}/repository/branches?order_by=name`,
    z.object({ name: z.string() }),
    BRANCH_PAGE_CAP,
  );
  return branches.map((list) => list.map((branch) => branch.name));
}
