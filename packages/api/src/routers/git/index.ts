import { ORPCError } from "@orpc/server";
import { resolveCanonicalWebOrigin } from "@otterdeploy/auth/web-origin";
import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider } from "@otterdeploy/db/schema";
import { env } from "@otterdeploy/env/server";
import { matchError } from "better-result";
import { and, eq } from "drizzle-orm";

import { orgScopedProcedure, requirePermission } from "../..";
import { scopedProjectIds } from "../../authz/api-key-scope";
import {
  buildManifestRequest,
  disconnectGithubInstallation,
  GithubAppNotConfiguredError,
  GithubInstallationInvalidError,
  getInstallationToken,
  listInstallationRepos,
  loadGithubAppForInstallation,
  loadGithubAppForOrgIfPresent,
  lookupInstallation,
  resolveRemoteDefaultBranch,
  sanitizeReturnTo,
  signInstallState,
} from "../../git";
import { syncGitlab } from "../../git/gitlab-connect";
import { manifestRepoRef } from "../../git/gitlab-ids";
import { reportPush } from "../../git/report-push";
import { syncRepos } from "../../git/repos";
import { inspectEnvFiles, inspectRepoTree, listRepoBranches } from "./inspect";
import { connectPublicRepo } from "./public-repos";
import {
  getInstallationForOrg,
  getProviderDetail,
  getRepoForOrg,
  listProvidersForOrg,
  listReposForInstallation,
  listResourcesForProvider,
} from "./queries";
import { gitlabRouter } from "./router-gitlab";

// Git provider writes (connect, sync, repo grants) change what every project
// in the organization can build from, so they need the same permission as
// other project edits, `project:update`. Disconnecting an installation and
// deleting a provider are org-wide (every project loses the source), so those
// two need `organization:update` like the other org-wide settings: admins and
// owners only, and no API key (keys are capped at the member role). Reads stay
// on `orgScopedProcedure`.
export const gitRouter = {
  ...gitlabRouter,

  reportPush: requirePermission({ push: ["report"] }).git.reportPush.handler(
    async ({ input, context, errors }) => {
      const reported = await reportPush({
        organizationId: context.activeOrganizationId,
        projectIds: scopedProjectIds(context.apiKey),
        repository: input.repository,
        branch: input.branch.replace(/^refs\/heads\//, ""),
        commit: input.commit,
        before: input.before,
        host: input.host,
      });
      const repository = input.host ? `${input.host}/${input.repository}` : input.repository;
      context.log.set({
        target: { type: "gitPush", id: `${repository}@${input.commit}` },
        push: { branch: input.branch, services: reported.unwrapOr([]).length },
      });
      if (reported.isErr()) {
        throw matchError(reported.error, {
          RepositoryNotFollowedError: (e) => errors.NOT_FOUND({ message: e.message }),
          CommitNotOnBranchError: (e) => errors.COMMIT_NOT_ON_BRANCH({ message: e.message }),
          PushNotAcceptedError: (e) => errors.TRY_AGAIN({ message: e.message }),
        });
      }
      return { services: reported.value };
    },
  ),

  list: orgScopedProcedure.git.list.handler(async ({ context }) => {
    return listProvidersForOrg(context.activeOrganizationId);
  }),

  startConnect: requirePermission({ project: ["update"] }).git.startConnect.handler(
    async ({ input, context, errors }) => {
      // App-install flow binds the GitHub callback to the initiating user.
      // Session-only; API-key actors have no user identity. Refused BEFORE the
      // provider lookup, so a key learns nothing about whether this
      // organization has a GitHub App configured.
      if (!context.session?.user) {
        throw new ORPCError("UNAUTHORIZED");
      }
      // The App slug is per-org, set when the manifest flow created the
      // provider row. No App → no slug → can't build an install URL.
      const [provider] = await db
        .select()
        .from(gitProvider)
        .where(
          and(
            eq(gitProvider.organizationId, context.activeOrganizationId),
            eq(gitProvider.kind, "github"),
          ),
        )
        .limit(1);
      if (!provider?.appSlug) {
        throw errors.NOT_CONFIGURED();
      }
      const state = await signInstallState({
        orgId: context.activeOrganizationId,
        userId: context.session.user.id,
        returnTo: sanitizeReturnTo(input.returnTo),
      });
      // GitHub App install URL: the user picks repos on GitHub, then GitHub
      // redirects to the App's configured callback URL with installation_id +
      // setup_action + our state param. Built off the host on the provider
      // row so future GHE installs Just Work.
      const host = provider.host;
      const base = host === "github.com" ? "https://github.com" : `https://${host}`;
      const url = new URL(`${base}/apps/${provider.appSlug}/installations/new`);
      url.searchParams.set("state", state);
      return { redirectUrl: url.toString() };
    },
  ),

  /**
   * Manifest flow: first half. Returns the form-action URL + manifest
   * JSON so the UI can auto-submit a form to GitHub's app-creation
   * page. GitHub then redirects to the callback registered at
   * `/api/integrations/github/manifest/callback`, which finishes the
   * exchange and persists the row.
   *
   * No NOT_CONFIGURED error: this endpoint IS the configuration path.
   * It runs even when no provider row exists yet (the common case for
   * a fresh install).
   */
  startManifest: requirePermission({ project: ["update"] }).git.startManifest.handler(
    async ({ input, context }) => {
      // Manifest flow binds the GitHub callback to the initiating user.
      // Session-only; API-key actors have no user identity.
      if (!context.session?.user) {
        throw new ORPCError("UNAUTHORIZED");
      }
      // GHE host (omit → github.com). Carried through the signed state so the
      // manifest callback exchanges the code against the right API + stores it.
      const host = input.host?.trim() || undefined;
      const state = await signInstallState({
        orgId: context.activeOrganizationId,
        userId: context.session.user.id,
        host,
        returnTo: sanitizeReturnTo(input.returnTo),
      });
      // Browser-facing URLs (redirect/callback/setup) go to the control plane the
      // operator's browser can reach. The local `.localhost` address in dev.
      // Only the webhook URL must be public (GitHub's servers POST it), so that
      // one gets the tunnel (PUBLIC_API_URL); prod is single-origin and falls back.
      //
      // Both resolve through the canonical origin first: these values are written
      // into the GitHub App's own settings and GitHub keeps them forever. An App
      // created against the raw server address goes on receiving webhooks over
      // plaintext at an IP that changes if the box does, and verifying a
      // control-plane domain later cannot rewrite them.
      const canonicalBase = await resolveCanonicalWebOrigin(env.BETTER_AUTH_URL);
      const canonicalWebhookBase = await resolveCanonicalWebOrigin(
        env.PUBLIC_API_URL ?? env.BETTER_AUTH_URL,
      );
      return buildManifestRequest({
        state,
        baseUrl: canonicalBase,
        webhookBaseUrl: canonicalWebhookBase,
        host,
        accountLogin: input.accountLogin ?? null,
        appName: input.appName,
      });
    },
  ),

  disconnect: requirePermission({ organization: ["update"] }).git.disconnect.handler(
    async ({ input, context, errors }) => {
      const inst = await getInstallationForOrg({
        installationDbId: input.installationId,
        organizationId: context.activeOrganizationId,
      });
      if (!inst) throw errors.NOT_FOUND();
      context.log.set({
        target: { type: "git_installation", id: input.installationId },
      });
      await disconnectGithubInstallation({
        organizationId: context.activeOrganizationId,
        installationDbId: input.installationId,
      });
      return { ok: true };
    },
  ),

  refreshRepos: requirePermission({ project: ["update"] }).git.refreshRepos.handler(
    async ({ input, context, errors }) => {
      const inst = await getInstallationForOrg({
        installationDbId: input.installationId,
        organizationId: context.activeOrganizationId,
      });
      if (!inst) throw errors.NOT_FOUND();
      context.log.set({
        target: { type: "git_installation", id: input.installationId },
      });

      if (inst.provider.kind === "gitlab") {
        const synced = await syncGitlab({
          organizationId: context.activeOrganizationId,
          installation: inst.installation,
        });
        if (synced.isOk()) return synced.value;
        const { message, reason } = synced.error;
        throw reason === "token"
          ? errors.TOKEN_REJECTED({ message })
          : errors.UPSTREAM({ message });
      }

      try {
        const tokenResp = await getInstallationToken(inst.installation.installationId);
        const appConfig = await loadGithubAppForInstallation(inst.installation.installationId);
        const { repositories, totalCount } = await listInstallationRepos(
          tokenResp.token,
          appConfig,
        );
        // Full sync: upsert everything GitHub granted and unlink what it
        // didn't. "Sync now" is the repair path, so it must converge the
        // mirror in both directions.
        await syncRepos(
          inst.installation.id,
          repositories.map((r) => ({
            id: r.id,
            node_id: r.node_id,
            full_name: r.full_name,
            name: r.name,
            private: r.private,
            default_branch: r.default_branch,
            clone_url: r.clone_url,
          })),
          { prune: true },
        );
        // Store GitHub's total_count (not repositories.length): it stays
        // truthful even if the page walk was cut short.
        await db
          .update(gitInstallation)
          .set({ repoCount: totalCount })
          .where(eq(gitInstallation.id, inst.installation.id));
        return { repoCount: totalCount };
      } catch (cause) {
        if (cause instanceof GithubAppNotConfiguredError) {
          throw errors.NOT_CONFIGURED();
        }
        // Installation gone on GitHub's side → tell the client to reinstall,
        // with a clear message (not a generic 500 "Internal server error").
        if (cause instanceof GithubInstallationInvalidError) {
          throw errors.REINSTALL_REQUIRED({ message: cause.message });
        }
        throw cause;
      }
    },
  ),

  getProvider: orgScopedProcedure.git.getProvider.handler(async ({ input, context, errors }) => {
    const detail = await getProviderDetail({
      providerId: input.providerId,
      organizationId: context.activeOrganizationId,
    });
    if (!detail) throw errors.NOT_FOUND();
    const { provider: p, installation: inst } = detail;
    return {
      id: p.id,
      kind: p.kind,
      displayName: p.displayName,
      host: p.host,
      appSlug: p.appSlug,
      externalAppId: p.externalAppId,
      createdAt: p.createdAt,
      secretsConfigured: {
        clientSecret: Boolean(p.clientSecretCiphertext),
        webhookSecret: Boolean(p.webhookSecretCiphertext),
        privateKey: Boolean(p.privateKeyPemCiphertext),
      },
      installation: inst
        ? {
            id: inst.installation.id,
            providerId: inst.installation.providerId,
            installationId: inst.installation.installationId,
            accountLogin: inst.installation.accountLogin,
            accountType: inst.installation.accountType,
            accountAvatarUrl: inst.installation.accountAvatarUrl,
            repoSelection: inst.installation.repoSelection,
            permissions: inst.installation.permissions,
            repoCount: inst.repoCount,
            tokenExpiresOn: inst.installation.accessTokenExpiresOn,
            createdAt: inst.installation.createdAt,
            suspendedAt: inst.installation.suspendedAt,
            revokedAt: inst.installation.revokedAt,
          }
        : null,
    };
  }),

  refetchPermissions: requirePermission({ project: ["update"] }).git.refetchPermissions.handler(
    async ({ input, context, errors }) => {
      const inst = await getInstallationForOrg({
        installationDbId: input.installationId,
        organizationId: context.activeOrganizationId,
      });
      // Only a GitHub App has permissions to ask about.
      if (inst?.provider.kind !== "github") throw errors.NOT_FOUND();
      const appConfig = await loadGithubAppForOrgIfPresent(context.activeOrganizationId);
      if (!appConfig) throw errors.NOT_CONFIGURED();
      try {
        const lookup = await lookupInstallation(inst.installation.installationId, appConfig);
        const permissions = lookup.permissions ?? {};
        await db
          .update(gitInstallation)
          .set({ permissions })
          .where(eq(gitInstallation.id, inst.installation.id));
        return { permissions };
      } catch (cause) {
        if (cause instanceof GithubInstallationInvalidError) {
          throw errors.REINSTALL_REQUIRED({ message: cause.message });
        }
        throw cause;
      }
    },
  ),

  resources: orgScopedProcedure.git.resources.handler(async ({ input, context }) => {
    return listResourcesForProvider({
      providerId: input.providerId,
      organizationId: context.activeOrganizationId,
    });
  }),

  deleteProvider: requirePermission({ organization: ["update"] }).git.deleteProvider.handler(
    async ({ input, context, errors }) => {
      // Cascade: installations are FK-cascade-deleted; git_repo rows keep their
      // history with installationId set null (FK is ON DELETE SET NULL).
      const deleted = await db
        .delete(gitProvider)
        .where(
          and(
            eq(gitProvider.id, input.providerId),
            eq(gitProvider.organizationId, context.activeOrganizationId),
          ),
        )
        .returning({ id: gitProvider.id });
      if (deleted.length === 0) throw errors.NOT_FOUND();
      return { ok: true };
    },
  ),

  listRepos: orgScopedProcedure.git.listRepos.handler(async ({ input, context, errors }) => {
    const inst = await getInstallationForOrg({
      installationDbId: input.installationId,
      organizationId: context.activeOrganizationId,
    });
    if (!inst) throw errors.NOT_FOUND();
    return listReposForInstallation(input.installationId);
  }),

  connectPublicRepo: requirePermission({ project: ["update"] }).git.connectPublicRepo.handler(
    async ({ input, context, errors }) => {
      context.log.set({ target: { type: "git_public_repo" } });
      const result = await connectPublicRepo({
        cloneUrl: input.cloneUrl,
        resolveDefaultBranch: resolveRemoteDefaultBranch,
      });
      if (result.isErr()) {
        // Operator-supplied URL was rejected. Surface the message so
        // the form can show what's wrong (missing owner/repo, http://, …).
        throw errors.INVALID_URL({ message: result.error.message });
      }
      return result.value;
    },
  ),

  inspectRepo: orgScopedProcedure.git.inspectRepo.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: { type: "git_repo", id: input.gitRepoId, path: input.path },
    });
    // gitRepoId is caller-supplied. A private (installation-backed) repo
    // must resolve to the caller's own org before we mint an installation
    // token and hand back its tree. NOT_FOUND (not FORBIDDEN) so a foreign
    // id is indistinguishable from a nonexistent one.
    const repo = await getRepoForOrg({
      gitRepoId: input.gitRepoId,
      organizationId: context.activeOrganizationId,
    });
    if (!repo) throw errors.NOT_FOUND();
    const result = await inspectRepoTree({
      gitRepoId: input.gitRepoId,
      path: input.path,
      ref: input.ref,
    });
    if (result.isErr()) {
      throw matchError(result.error, {
        InspectRepoNotFoundError: () => errors.NOT_FOUND(),
        InspectRepoNotConfiguredError: (err) => errors.NOT_CONFIGURED({ message: err.message }),
        InspectRepoRateLimitedError: (err) => errors.RATE_LIMITED({ message: err.message }),
        InspectRepoUpstreamError: (err) => errors.UPSTREAM({ message: err.message }),
      });
    }
    return result.value;
  }),

  listBranches: orgScopedProcedure.git.listBranches.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: { type: "git_repo", id: input.gitRepoId },
    });
    const repo = await getRepoForOrg({
      gitRepoId: input.gitRepoId,
      organizationId: context.activeOrganizationId,
    });
    if (!repo) throw errors.NOT_FOUND();
    const result = await listRepoBranches(input.gitRepoId);
    if (result.isErr()) {
      throw matchError(result.error, {
        InspectRepoNotFoundError: () => errors.NOT_FOUND(),
        InspectRepoNotConfiguredError: (err) => errors.NOT_CONFIGURED({ message: err.message }),
        InspectRepoRateLimitedError: (err) => errors.RATE_LIMITED({ message: err.message }),
        InspectRepoUpstreamError: (err) => errors.UPSTREAM({ message: err.message }),
      });
    }
    return result.value;
  }),

  getRepo: orgScopedProcedure.git.getRepo.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: { type: "git_repo", id: input.gitRepoId },
    });
    const row = await getRepoForOrg({
      gitRepoId: input.gitRepoId,
      organizationId: context.activeOrganizationId,
    });
    if (!row) throw errors.NOT_FOUND();
    return {
      fullName: row.fullName,
      ref: manifestRepoRef(row),
      defaultBranch: row.defaultBranch ?? "main",
    };
  }),

  inspectEnv: orgScopedProcedure.git.inspectEnv.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: { type: "git_repo", id: input.gitRepoId, path: input.path },
    });
    const repo = await getRepoForOrg({
      gitRepoId: input.gitRepoId,
      organizationId: context.activeOrganizationId,
    });
    if (!repo) throw errors.NOT_FOUND();
    const result = await inspectEnvFiles(input.gitRepoId, input.path, input.ref);
    if (result.isErr()) {
      throw matchError(result.error, {
        InspectRepoNotFoundError: () => errors.NOT_FOUND(),
        InspectRepoNotConfiguredError: (err) => errors.NOT_CONFIGURED({ message: err.message }),
        InspectRepoRateLimitedError: (err) => errors.RATE_LIMITED({ message: err.message }),
        InspectRepoUpstreamError: (err) => errors.UPSTREAM({ message: err.message }),
      });
    }
    return result.value;
  }),
};
