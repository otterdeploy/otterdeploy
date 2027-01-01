/**
 * The repository an inspection reads (see inspect.ts): where it is, which
 * connection reaches it, and at which branch.
 */
import { db } from "@otterdeploy/db";
import { gitInstallation, gitRepo } from "@otterdeploy/db/schema";
import { hasPrefix, ID_PREFIX } from "@otterdeploy/shared/id";
import { splitRepoPath } from "@otterdeploy/shared/repo-ref";
import { eq } from "drizzle-orm";

import { hostKeyOf } from "../../git/gitlab-ids";

export interface RepoBinding {
  owner: string;
  repo: string;
  /** GitHub's installation id, or a GitLab connection's `gitlab:` key. */
  installationGithubId: string | null;
  cloneUrl: string;
  defaultBranch: string;
  /** The branch the tree/file reads target: the default unless the caller
   *  asked for another (the wizard's Branch field, see {@link atRef}). */
  ref: string;
}

/** The binding read at `ref` instead of its default branch; a blank ref
 *  keeps the default. */
export function atRef(binding: RepoBinding, ref: string | undefined): RepoBinding {
  const wanted = ref?.trim();
  return wanted ? { ...binding, ref: wanted } : binding;
}

export async function resolveRepoBinding(gitRepoId: string): Promise<RepoBinding | null> {
  // Every gitRepo row's id is minted by `createId` with the `gitr_` prefix
  // (legacy `gitrepo_` included via hasPrefix), so a string without it cannot
  // match a row. The guard both skips the doomed query and narrows the raw
  // string to the branded column type without a cast.
  if (!hasPrefix(gitRepoId, ID_PREFIX.gitRepo)) return null;
  const [row] = await db
    .select({
      installationId: gitRepo.installationId,
      fullName: gitRepo.fullName,
      defaultBranch: gitRepo.defaultBranch,
      cloneUrl: gitRepo.cloneUrl,
      providerRepoId: gitRepo.providerRepoId,
    })
    .from(gitRepo)
    .where(eq(gitRepo.id, gitRepoId))
    .limit(1);
  if (!row) return null;

  const path = splitRepoPath(row.fullName);
  if (!path) return null;
  const { owner, name: repo } = path;

  let installationGithubId: string | null = null;
  if (row.installationId) {
    const [inst] = await db
      .select({ installationId: gitInstallation.installationId })
      .from(gitInstallation)
      .where(eq(gitInstallation.id, row.installationId))
      .limit(1);
    installationGithubId = inst?.installationId ?? null;
  }
  installationGithubId = hostKeyOf(row, installationGithubId);

  const defaultBranch = row.defaultBranch ?? "main";
  const { cloneUrl } = row;
  return { owner, repo, installationGithubId, cloneUrl, defaultBranch, ref: defaultBranch };
}
