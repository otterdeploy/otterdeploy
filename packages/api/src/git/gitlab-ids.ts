/**
 * How GitLab rows are told apart from GitHub ones, and named.
 *
 * Both providers share `git_installation` and `git_repo`. A GitLab row carries
 * a `gitlab:` key where a GitHub one carries the id GitHub gave it, so every
 * place that already passes an installation id along can tell which host to ask
 * without another column or another lookup. Pure: no database, no network.
 */
import type { OrganizationId } from "@otterdeploy/shared/id";

import { randomUUID } from "node:crypto";

/** Starts the made-up ids of GitLab rows. Nothing GitHub issues contains it. */
export const GITLAB_KEY_PREFIX = "gitlab:";

/** The `git_installation.installation_id` of a new GitLab access token. */
export function newGitlabInstallationKey(): string {
  return `${GITLAB_KEY_PREFIX}${randomUUID()}`;
}

export function isGitlabInstallation(installationId: string | null): installationId is string {
  return installationId !== null && installationId.startsWith(GITLAB_KEY_PREFIX);
}

/** `git_repo.provider_repo_id` of a GitLab project: see the column's comment
 *  for why the organization and the host are part of it. */
export function gitlabRepoKey(input: {
  organizationId: OrganizationId;
  host: string;
  projectId: number;
}): string {
  return `${GITLAB_KEY_PREFIX}${input.organizationId}:${input.host}:${input.projectId}`;
}

interface RepoRow {
  providerRepoId: string;
  installationId: string | null;
}

export function isGitlabRepo(repo: Pick<RepoRow, "providerRepoId">): boolean {
  return repo.providerRepoId.startsWith(GITLAB_KEY_PREFIX);
}

/** Stands in for the connection of a GitLab repository that has none any more. */
const DISCONNECTED = `${GITLAB_KEY_PREFIX}disconnected`;

/**
 * What to reach a repository's host with, from its row and the
 * `installation_id` of its connection. Null is an anonymous read from GitHub,
 * so a GitLab repository must never come out as null: the same name may exist
 * there and belong to somebody else. Without a connection it gets a key that
 * loads none, and the caller gets told to connect GitLab again.
 */
export function hostKeyOf(
  repo: Pick<RepoRow, "providerRepoId">,
  installationId: string | null,
): string | null {
  return installationId ?? (isGitlabRepo(repo) ? DISCONNECTED : null);
}

/**
 * May `organizationId` use this row? `providerOrganizationId` is the owner of
 * the connection the row hangs on, when it has one. Without a connection a
 * GitHub or public-URL row is shared, as it always was; a GitLab project whose
 * connection is gone still belongs to the organization that connected it.
 */
export function repoBelongsTo(
  repo: RepoRow,
  providerOrganizationId: string | null,
  organizationId: OrganizationId,
): boolean {
  if (repo.installationId !== null) return providerOrganizationId === organizationId;
  return (
    !isGitlabRepo(repo) || repo.providerRepoId.startsWith(`${GITLAB_KEY_PREFIX}${organizationId}:`)
  );
}

/** A private repository cannot be cloned anonymously. Neither can one on a
 *  connected GitLab, whatever its visibility: an instance may require a login
 *  for everything. */
export function needsCloneLogin(repo: { isPrivate: boolean; providerRepoId: string }): boolean {
  return repo.isPrivate || isGitlabRepo(repo);
}

/** What a manifest calls this repository (see @otterdeploy/shared/repo-ref). */
export function manifestRepoRef(repo: {
  providerRepoId: string;
  fullName: string;
  cloneUrl: string;
}): string {
  return isGitlabRepo(repo) ? `${new URL(repo.cloneUrl).host}/${repo.fullName}` : repo.fullName;
}
