/**
 * Resolve a `git_repo` binding (by id) into everything a build needs to CLONE
 * it: the clone URL, owner/repo, default branch, and (crucially) the GitHub
 * *numeric* installation id for minting a short-lived clone token on PRIVATE
 * repos.
 *
 * This translation (internal `git_installation.id` FK → GitHub numeric
 * installation id) was duplicated inline in the builder's `load.ts` (git
 * services) and `manifest-apply-git.ts`. Compose now needs the exact same
 * resolution, so it lives here and both the API (create/enqueue) and the build
 * worker (`compose-build.ts`, via `@otterdeploy/api/git/repo-binding`) call it.
 *
 * Gated on `needsCloneLogin`, mirroring services: a public repo clones fine
 * over anonymous HTTPS, so a public repo whose installation was later orphaned
 * (app removed/reconnected) still builds; only a private repo, or one on a
 * connected GitLab, hard-fails with a reconnect hint.
 *
 * Tenant-scoped: the id is caller-supplied on compose create and
 * manifest apply, so the repo must resolve to the caller's own organization
 * through installation → provider. Same rule as `getRepoForOrg`: a repo with
 * no installation is a shared public-URL row any org may build from (a GitLab
 * one stays with the org that connected it); one with an installation that
 * belongs to another org is reported as not found, so its installation token
 * is never minted and its name never echoed back.
 */
import type { GitRepoId, OrganizationId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider, gitRepo } from "@otterdeploy/db/schema";
import { splitRepoPath } from "@otterdeploy/shared/repo-ref";
import { TaggedError } from "better-result";
import { eq } from "drizzle-orm";

import { isGitlabRepo, needsCloneLogin, repoBelongsTo } from "./gitlab-ids";

class RepoBindingError extends TaggedError("RepoBindingError")<{
  message: string;
}>() {
  constructor(message: string) {
    super({ message });
  }
}

export interface RepoCloneBinding {
  gitRepoId: GitRepoId;
  /** `owner/repo`, or a GitLab project's `group/…/project`. */
  fullName: string;
  owner: string;
  repo: string;
  cloneUrl: string;
  defaultBranch: string;
  isPrivate: boolean;
  /** Which connection to log in with: GitHub's NUMERIC installation id for
   *  token minting, or a GitLab connection's `gitlab:` key. Null when the repo
   *  clones anonymously (public, or no installation linked). Hand it to
   *  ./repo-host.ts, which knows the difference. */
  githubInstallationId: string | null;
}

/**
 * Load + resolve the clone binding for a `git_repo` owned by `organizationId`.
 * Throws `RepoBindingError` when the repo row is missing or belongs to another
 * organization, its `full_name` is malformed, or a PRIVATE repo's installation
 * can't be resolved (needs a reconnect).
 */
export async function resolveRepoCloneBinding(
  id: GitRepoId,
  organizationId: OrganizationId,
): Promise<RepoCloneBinding> {
  const [row] = await db
    .select({ repo: gitRepo, providerOrganizationId: gitProvider.organizationId })
    .from(gitRepo)
    .leftJoin(gitInstallation, eq(gitInstallation.id, gitRepo.installationId))
    .leftJoin(gitProvider, eq(gitProvider.id, gitInstallation.providerId))
    .where(eq(gitRepo.id, id))
    .limit(1);
  if (!row || !repoBelongsTo(row.repo, row.providerOrganizationId, organizationId)) {
    throw new RepoBindingError(`git_repo ${id} not found`);
  }
  const { repo } = row;
  const path = splitRepoPath(repo.fullName);
  if (!path) {
    throw new RepoBindingError(`git_repo ${id} has a malformed full_name "${repo.fullName}"`);
  }

  let githubInstallationId: string | null = null;
  if (!repo.installationId && isGitlabRepo(repo)) {
    throw new RepoBindingError(
      `${repo.fullName} is not reachable through a GitLab connection any more, reconnect GitLab in Workspace → Git providers`,
    );
  }
  if (repo.installationId && needsCloneLogin(repo)) {
    const [inst] = await db
      .select({ installationId: gitInstallation.installationId })
      .from(gitInstallation)
      .where(eq(gitInstallation.id, repo.installationId))
      .limit(1);
    if (!inst) {
      throw new RepoBindingError(
        `git_installation ${repo.installationId} not found, reconnect GitHub in Workspace → Git providers`,
      );
    }
    githubInstallationId = inst.installationId;
  }

  return {
    gitRepoId: id,
    fullName: repo.fullName,
    owner: path.owner,
    repo: path.name,
    cloneUrl: repo.cloneUrl,
    defaultBranch: repo.defaultBranch,
    isPrivate: repo.isPrivate,
    githubInstallationId,
  };
}
