import type {
  GitInstallationId,
  GitProviderId,
  GitRepoId,
  OrganizationId,
} from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import {
  gitInstallation,
  gitProvider,
  gitRepo,
  project,
  resource,
  serviceResource,
} from "@otterdeploy/db/schema";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { manifestRepoRef, repoBelongsTo } from "../../git/gitlab-ids";

/**
 * Repo count for an installation, honest about what we actually know:
 *
 *   1. `git_installation.repo_count`: GitHub's `total_count`, written by every
 *      full sync. The source of truth when present.
 *   2. Fallback for rows that predate the column: the count of synced
 *      `git_repo` rows, but only when non-zero. Zero mirrored rows means
 *      "never synced", NOT "the installation has no repos", so it surfaces
 *      as null and the UI renders "–" instead of a confident wrong 0.
 */
const installationRepoCountSql = sql<
  number | null
>`coalesce(${gitInstallation.repoCount}, nullif((select count(*) from ${gitRepo} where ${gitRepo.installationId} = ${gitInstallation.id}), 0))::int`;

export async function listProvidersForOrg(organizationId: OrganizationId) {
  const providers = await db
    .select()
    .from(gitProvider)
    .where(eq(gitProvider.organizationId, organizationId))
    .orderBy(asc(gitProvider.createdAt));
  if (providers.length === 0) return [];

  const providerIds = providers.map((p) => p.id);
  const installations = await db
    .select({
      installation: gitInstallation,
      repoCount: installationRepoCountSql,
    })
    .from(gitInstallation)
    .where(inArray(gitInstallation.providerId, providerIds))
    .orderBy(asc(gitInstallation.createdAt));

  // A reinstall mints a fresh GitHub installation id, so the disconnected
  // account's soft-revoked row (kept for deploy history) would sit next to
  // its active replacement forever. Show a revoked row only while the same
  // account has no active installation. As a "this is dead, reinstall" cue.
  const accountKey = (i: typeof gitInstallation.$inferSelect) =>
    `${i.providerId}:${i.accountType}/${i.accountLogin}`;
  const activeAccounts = new Set(
    installations.filter((r) => !r.installation.revokedAt).map((r) => accountKey(r.installation)),
  );
  const visible = installations.filter(
    (r) => !r.installation.revokedAt || !activeAccounts.has(accountKey(r.installation)),
  );

  return providers.map((p) => ({
    id: p.id,
    kind: p.kind,
    displayName: p.displayName,
    host: p.host,
    createdAt: p.createdAt,
    installations: visible
      .filter((row) => row.installation.providerId === p.id)
      .map((row) => ({
        id: row.installation.id,
        providerId: row.installation.providerId,
        installationId: row.installation.installationId,
        accountLogin: row.installation.accountLogin,
        accountType: row.installation.accountType,
        accountAvatarUrl: row.installation.accountAvatarUrl,
        repoSelection: row.installation.repoSelection,
        suspendedAt: row.installation.suspendedAt,
        revokedAt: row.installation.revokedAt,
        createdAt: row.installation.createdAt,
        repoCount: row.repoCount,
        tokenExpiresOn: row.installation.accessTokenExpiresOn,
      })),
  }));
}

export async function getInstallationForOrg(args: {
  installationDbId: GitInstallationId;
  organizationId: OrganizationId;
}) {
  const inst = await db
    .select({ installation: gitInstallation, provider: gitProvider })
    .from(gitInstallation)
    .innerJoin(gitProvider, eq(gitProvider.id, gitInstallation.providerId))
    .where(
      and(
        eq(gitInstallation.id, args.installationDbId),
        eq(gitProvider.organizationId, args.organizationId),
      ),
    )
    .limit(1);
  return inst[0];
}

/** Full provider row + its (single) installation with repo count. Powers the
 *  GitHub App detail page. Returns null when the provider isn't in this org. */
export async function getProviderDetail(args: {
  providerId: GitProviderId;
  organizationId: OrganizationId;
}) {
  const [provider] = await db
    .select()
    .from(gitProvider)
    .where(
      and(eq(gitProvider.id, args.providerId), eq(gitProvider.organizationId, args.organizationId)),
    )
    .limit(1);
  if (!provider) return null;

  // Prefer the newest ACTIVE installation: after a reinstall the oldest row
  // is the soft-revoked leftover, which would wrongly front the detail page.
  const [installation] = await db
    .select({
      installation: gitInstallation,
      repoCount: installationRepoCountSql,
    })
    .from(gitInstallation)
    .where(eq(gitInstallation.providerId, provider.id))
    .orderBy(sql`(${gitInstallation.revokedAt} is not null) asc`, desc(gitInstallation.createdAt))
    .limit(1);

  return { provider, installation: installation ?? null };
}

/** Projects deploying from a repo owned by this provider's installation,
 *  the "Resources" tab. */
export async function listResourcesForProvider(args: {
  providerId: GitProviderId;
  organizationId: OrganizationId;
}) {
  // Repo binding lives on services now. List the (project, repo, branch) each
  // git service bound to this provider's repos deploys from. Distinct so a
  // project with several services on the same repo+branch collapses to one row,
  // while a project deploying from multiple repos yields one row per repo.
  return db
    .selectDistinct({
      projectId: project.id,
      projectName: project.name,
      projectSlug: project.slug,
      productionBranch: serviceResource.branch,
      repoFullName: gitRepo.fullName,
    })
    .from(serviceResource)
    .innerJoin(resource, eq(resource.id, serviceResource.resourceId))
    .innerJoin(project, eq(project.id, resource.projectId))
    .innerJoin(gitRepo, eq(gitRepo.id, serviceResource.gitRepoId))
    .innerJoin(gitInstallation, eq(gitInstallation.id, gitRepo.installationId))
    .where(
      and(
        eq(gitInstallation.providerId, args.providerId),
        eq(project.organizationId, args.organizationId),
      ),
    )
    .orderBy(asc(project.name));
}

export async function listReposForInstallation(installationDbId: GitInstallationId) {
  const repos = await db
    .select({
      providerRepoId: gitRepo.providerRepoId,
      id: gitRepo.id,
      fullName: gitRepo.fullName,
      defaultBranch: gitRepo.defaultBranch,
      isPrivate: gitRepo.isPrivate,
      cloneUrl: gitRepo.cloneUrl,
    })
    .from(gitRepo)
    .where(eq(gitRepo.installationId, installationDbId))
    .orderBy(asc(gitRepo.fullName));
  return repos.map(({ providerRepoId, ...repo }) => ({
    ...repo,
    ref: manifestRepoRef({ providerRepoId, ...repo }),
  }));
}

/**
 * Org-scoped `git_repo` lookup. The tenant boundary for every endpoint that
 * takes a caller-supplied `gitRepoId` (getRepo, inspectRepo, listBranches,
 * inspectEnv). A repo with no installation is a public-URL binding
 * (`connectPublicRepo`): by design those rows aren't tenant-scoped (the data
 * IS public GitHub content, and two orgs pasting the same URL share the row.
 * See public-repos.ts), so any authenticated org may read it; only a GitLab
 * repo whose connection is gone stays with the org that had it. A repo that
 * DOES have an installation is private-installation-backed and must resolve
 * to the caller's own org through installation → provider → organizationId,
 * otherwise this returns undefined so the caller 404s instead of leaking
 * another tenant's private repo contents / minting them an installation token.
 */
export async function getRepoForOrg(args: {
  gitRepoId: GitRepoId;
  organizationId: OrganizationId;
}) {
  const [row] = await db
    .select({
      id: gitRepo.id,
      fullName: gitRepo.fullName,
      defaultBranch: gitRepo.defaultBranch,
      isPrivate: gitRepo.isPrivate,
      cloneUrl: gitRepo.cloneUrl,
      providerRepoId: gitRepo.providerRepoId,
      installationId: gitRepo.installationId,
      providerOrganizationId: gitProvider.organizationId,
    })
    .from(gitRepo)
    .leftJoin(gitInstallation, eq(gitInstallation.id, gitRepo.installationId))
    .leftJoin(gitProvider, eq(gitProvider.id, gitInstallation.providerId))
    .where(eq(gitRepo.id, args.gitRepoId))
    .limit(1);
  if (!row || !repoBelongsTo(row, row.providerOrganizationId, args.organizationId)) {
    return undefined;
  }
  return row;
}
