/**
 * Connect a GitLab with an access token, and keep the list of repositories it
 * reaches in step. The GitLab counterpart of ./connect.ts.
 *
 * One organization connects one GitLab (a `git_provider` row). Each access
 * token is a connection below it (a `git_installation` row), because a group
 * or project token reaches that group or project and nothing else.
 *
 * The token is checked before anything is stored: that it works, that it has
 * the scopes a build needs, and that it reaches at least one repository.
 * Repository rows are keyed by organization, host and project id, so
 * connecting again after a disconnect, or with another token, finds the same
 * rows and every service bound to them keeps its binding.
 */
import type { GitInstallationId, GitProviderId, OrganizationId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider } from "@otterdeploy/db/schema";
import { isRepoHost } from "@otterdeploy/shared/repo-ref";
import { Result, TaggedError } from "better-result";
import { and, count, eq, isNull } from "drizzle-orm";

import type { GitlabError } from "./gitlab-api";

import { encryptForDomain } from "../lib/crypto";
import { loadGitlabConnection } from "./gitlab-connection";
import { gitlabRepoKey, newGitlabInstallationKey } from "./gitlab-ids";
import { inspectToken, type TokenReach } from "./gitlab-token";
import { syncRepos } from "./repos";

class GitlabAddressError extends TaggedError("GitlabAddressError")<{
  message: string;
}>() {
  constructor(message: string) {
    super({ message });
  }
}

/** Another GitLab is connected already. */
class GitlabHostInUseError extends TaggedError("GitlabHostInUseError")<{
  message: string;
}>() {
  constructor(host: string) {
    super({
      message: `This organization is connected to ${host}. Disconnect that first to use another GitLab.`,
    });
  }
}

/** The host in `https://git.example.com`, or in a bare `git.example.com`. */
export function gitlabHostOf(baseUrl: string): Result<string, GitlabAddressError> {
  const fail = (message: string) => Result.err(new GitlabAddressError(message));
  const typed = baseUrl.trim();
  const url = URL.parse(typed.includes("://") ? typed : `https://${typed}`);
  if (!url) return fail("That is not an address, like https://git.example.com.");
  if (url.protocol !== "https:") {
    return fail("The address has to start with https://, or the access token could be read.");
  }
  if (url.username || url.password) return fail("Leave the login out of the address.");
  if (url.pathname !== "/" || url.search || url.hash) {
    return fail("Enter the address alone, without a path: https://git.example.com.");
  }
  if (!isRepoHost(url.host)) return fail("The address needs a hostname, like git.example.com.");
  return Result.ok(url.host.toLowerCase());
}

/** What the connection is called: its only project, or the group all of its
 *  projects are in. */
export function accountPathOf(paths: readonly string[], host: string): string {
  const [first, ...rest] = paths;
  if (!first) return host;
  if (rest.length === 0) return first;
  const shared = rest.reduce<string[]>(
    (group, path) => {
      const parts = path.split("/");
      const differs = group.findIndex((part, i) => part !== parts[i]);
      return differs === -1 ? group : group.slice(0, differs);
    },
    first.split("/").slice(0, -1),
  );
  return shared.join("/") || host;
}

/** Write what the token reaches: the repository rows and the connection's own
 *  columns. */
async function storeReach(
  installationDbId: GitInstallationId,
  organizationId: OrganizationId,
  host: string,
  { projects, expiresOn }: TokenReach,
): Promise<void> {
  await syncRepos(
    installationDbId,
    projects.map((project) => ({
      id: gitlabRepoKey({ organizationId, host, projectId: project.id }),
      full_name: project.path_with_namespace,
      name: project.path_with_namespace,
      private: project.visibility !== "public",
      default_branch: project.default_branch ?? undefined,
      // Built here, not taken from the answer: the token goes to this host.
      clone_url: `https://${host}/${project.path_with_namespace}.git`,
    })),
    { prune: true },
  );
  await db
    .update(gitInstallation)
    .set({
      repoCount: projects.length,
      accountLogin: accountPathOf(
        projects.map((project) => project.path_with_namespace),
        host,
      ),
      accessTokenExpiresOn: expiresOn,
    })
    .where(eq(gitInstallation.id, installationDbId));
}

interface ConnectGitlabInput {
  organizationId: OrganizationId;
  baseUrl: string;
  token: string;
  /** Only pass true for an installation administrator. */
  allowPrivateAddress: boolean;
  /** Replace this connection's token. Has to be this organization's. */
  replace?: GitInstallationId;
}

interface ConnectedGitlab {
  installationId: GitInstallationId;
  accountLogin: string;
  repoCount: number;
}

type ConnectGitlabError = GitlabAddressError | GitlabHostInUseError | GitlabError;

async function currentGitlab(organizationId: OrganizationId) {
  const [provider] = await db
    .select({
      id: gitProvider.id,
      host: gitProvider.host,
      allowPrivateAddress: gitProvider.allowPrivateAddress,
    })
    .from(gitProvider)
    .where(and(eq(gitProvider.organizationId, organizationId), eq(gitProvider.kind, "gitlab")))
    .limit(1);
  if (!provider) return null;
  const [live] = await db
    .select({ connections: count() })
    .from(gitInstallation)
    .where(and(eq(gitInstallation.providerId, provider.id), isNull(gitInstallation.revokedAt)));
  return { ...provider, inUse: (live?.connections ?? 0) > 0 };
}

async function upsertProvider(
  organizationId: OrganizationId,
  host: string,
  allowPrivateAddress: boolean,
): Promise<GitProviderId> {
  const values = { host, allowPrivateAddress, displayName: `GitLab (${host})` };
  const [row] = await db
    .insert(gitProvider)
    .values({ organizationId, kind: "gitlab", ...values })
    .onConflictDoUpdate({ target: [gitProvider.organizationId, gitProvider.kind], set: values })
    .returning({ id: gitProvider.id });
  if (!row) throw new Error("git_provider upsert returned no row");
  return row.id;
}

async function storeToken(
  providerId: GitProviderId,
  token: string,
  replace: GitInstallationId | undefined,
): Promise<GitInstallationId> {
  const accessTokenCiphertext = await encryptForDomain(token, "git-secrets");
  const [row] = replace
    ? await db
        .update(gitInstallation)
        .set({ accessTokenCiphertext, revokedAt: null })
        .where(and(eq(gitInstallation.id, replace), eq(gitInstallation.providerId, providerId)))
        .returning({ id: gitInstallation.id })
    : await db
        .insert(gitInstallation)
        .values({
          providerId,
          installationId: newGitlabInstallationKey(),
          // Named by storeReach, from what the token reaches.
          accountLogin: "",
          accountType: "organization",
          repoSelection: "all",
          accessTokenCiphertext,
        })
        .returning({ id: gitInstallation.id });
  if (!row) throw new Error("git_installation write returned no row");
  return row.id;
}

export async function connectGitlab(
  input: ConnectGitlabInput,
): Promise<Result<ConnectedGitlab, ConnectGitlabError>> {
  return Result.gen(async function* () {
    const { organizationId, token, replace } = input;
    const host = yield* gitlabHostOf(input.baseUrl);
    const current = await currentGitlab(organizationId);
    if (current && current.host !== host && current.inUse) {
      return Result.err(new GitlabHostInUseError(current.host));
    }
    // An approval belongs to the host it was given for.
    const allowPrivateAddress =
      input.allowPrivateAddress || (current?.host === host && current.allowPrivateAddress);

    const reach = yield* await inspectToken({ host, token, allowPrivateAddress });
    const providerId = await upsertProvider(organizationId, host, allowPrivateAddress);
    const installationId = await storeToken(providerId, token, replace);
    await storeReach(installationId, organizationId, host, reach);
    return Result.ok({
      installationId,
      accountLogin: accountPathOf(
        reach.projects.map((project) => project.path_with_namespace),
        host,
      ),
      repoCount: reach.projects.length,
    });
  });
}

/** "Sync now": read what the stored token reaches today. */
export async function syncGitlab(input: {
  organizationId: OrganizationId;
  installation: { id: GitInstallationId; installationId: string };
}): Promise<Result<{ repoCount: number }, GitlabError>> {
  const { organizationId, installation } = input;
  return Result.gen(async function* () {
    const connection = yield* await loadGitlabConnection(installation.installationId);
    const reach = yield* await inspectToken(connection);
    await storeReach(installation.id, organizationId, connection.host, reach);
    return Result.ok({ repoCount: reach.projects.length });
  });
}
