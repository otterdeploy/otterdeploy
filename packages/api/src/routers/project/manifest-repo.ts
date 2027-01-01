/**
 * From the name a manifest gives a repository to the row it stands for.
 */
import type { GitRepoId, OrganizationId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider, gitRepo } from "@otterdeploy/db/schema/git";
import { parseRepoRef } from "@otterdeploy/shared/repo-ref";
import { and, eq, isNull, like, not, sql } from "drizzle-orm";

import { GITLAB_KEY_PREFIX } from "../../git/gitlab-ids";

/**
 * Resolve a manifest's portable `owner/repo` to the internal git_repo row id,
 * scoped to the org. Prefers an installation-backed row the org owns; falls
 * back to a public (installationId-null, tenant-shared) row. Returns null when
 * the repo isn't connected. The service still stages, and its build fails with
 * a clear "no git repo binding" until the operator connects/picks the repo.
 * Org-scoped: prefer an installation-backed row this org owns, else a public one.
 *
 * `host/group/…/name` is a repository on the org's connected GitLab and only
 * ever resolves there; `owner/repo` never does, even when GitLab has one of
 * that name (see @otterdeploy/shared/repo-ref).
 */
export async function resolveManifestRepo(
  repo: string | undefined,
  organizationId: OrganizationId,
): Promise<GitRepoId | null> {
  if (!repo) return null;
  const ref = parseRepoRef(repo);
  if (ref?.host) return resolveGitlabRepo(ref.host, ref.path, organizationId);
  const [owned] = await db
    .select({ id: gitRepo.id })
    .from(gitRepo)
    .innerJoin(gitInstallation, eq(gitInstallation.id, gitRepo.installationId))
    .innerJoin(gitProvider, eq(gitProvider.id, gitInstallation.providerId))
    .where(
      and(
        eq(gitRepo.fullName, repo),
        eq(gitProvider.organizationId, organizationId),
        eq(gitProvider.kind, "github"),
      ),
    )
    .limit(1);
  if (owned) return owned.id;
  const [pub] = await db
    .select({ id: gitRepo.id })
    .from(gitRepo)
    .where(
      and(
        eq(gitRepo.fullName, repo),
        isNull(gitRepo.installationId),
        not(like(gitRepo.providerRepoId, `${GITLAB_KEY_PREFIX}%`)),
      ),
    )
    .limit(1);
  return pub?.id ?? null;
}

async function resolveGitlabRepo(
  host: string,
  path: string,
  organizationId: OrganizationId,
): Promise<GitRepoId | null> {
  const [row] = await db
    .select({ id: gitRepo.id })
    .from(gitRepo)
    .innerJoin(gitInstallation, eq(gitInstallation.id, gitRepo.installationId))
    .innerJoin(gitProvider, eq(gitProvider.id, gitInstallation.providerId))
    .where(
      and(
        // GitLab paths are unique whatever their case.
        eq(sql`lower(${gitRepo.fullName})`, path.toLowerCase()),
        eq(gitProvider.organizationId, organizationId),
        eq(gitProvider.kind, "gitlab"),
        eq(gitProvider.host, host),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}
