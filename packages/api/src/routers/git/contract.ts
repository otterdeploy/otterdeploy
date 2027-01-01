/**
 * Git provider RPC contract.
 *
 * Surface:
 *   list: providers + installations + repo counts for the active org
 *   startConnect: returns the GitHub App install URL with a signed state
 *   disconnect: soft-revokes an installation
 *   refreshRepos: re-syncs the installation's repo list from GitHub
 *   listRepos: accessible repos for an installation (DB-side, no API)
 */

import { oc } from "@orpc/contract";
import { isRepoHost } from "@otterdeploy/shared/repo-ref";
import * as z from "zod";

import {
  gitInstallationIdField,
  gitProviderIdField,
  gitRepoIdField,
} from "../project/contract/shared";

const tag = "git";
const basePath = "/git";

const gitProviderKindSchema = z.enum(["github", "gitlab"]);

const gitRepoViewSchema = z.object({
  id: gitRepoIdField,
  fullName: z.string(),
  /** What a manifest's `repo` calls it: `owner/name`, or with its host in
   *  front for a GitLab repository. */
  ref: z.string(),
  defaultBranch: z.string(),
  isPrivate: z.boolean(),
  cloneUrl: z.string(),
});

export const gitInstallationViewSchema = z.object({
  id: gitInstallationIdField,
  providerId: gitProviderIdField,
  installationId: z.string(),
  accountLogin: z.string(),
  accountType: z.enum(["user", "organization"]),
  accountAvatarUrl: z.string().nullable(),
  repoSelection: z.enum(["all", "selected"]),
  suspendedAt: z.date().nullable(),
  revokedAt: z.date().nullable(),
  createdAt: z.date(),
  /** Repos GitHub grants this installation. Null = never successfully
   *  fetched (or revoked). Render "–", not 0. */
  repoCount: z.number().int().min(0).nullable(),
  /** GitLab: the last day its access token works, `YYYY-MM-DD`. */
  tokenExpiresOn: z.string().nullable(),
});

export const gitProviderViewSchema = z.object({
  id: gitProviderIdField,
  kind: gitProviderKindSchema,
  displayName: z.string(),
  host: z.string(),
  installations: z.array(gitInstallationViewSchema),
  createdAt: z.date(),
});

// GET input must be object/any/unknown for the OpenAPI generator; optional
// empty object keeps "no input" valid.
const listGitProvidersInput = z.object({}).optional();

/** Dashboard-relative path to send the operator back to after the GitHub
 *  round-trip (e.g. the deploy wizard they started from). The handler
 *  rejects anything that isn't a same-app path. */
const returnToField = z.string().max(512).optional();

const startConnectInput = z.object({
  /** The providers connected by a browser round-trip. */
  kind: z.enum(["github"]),
  returnTo: returnToField,
});

const startConnectOutput = z.object({
  /** Absolute URL the operator should be redirected to. */
  redirectUrl: z.url(),
});

/** A DNS hostname, optionally with a port: what goes between `https://` and
 *  the path of the App-creation URL. */
const GITHUB_HOST =
  /^(?=.{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/i;

const startManifestInput = z.object({
  /** Optional GitHub org login: when set, the manifest form POSTs to
   *  the org's app-creation URL so the operator doesn't have to switch
   *  account context on GitHub. */
  accountLogin: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, "Enter a GitHub organization login.")
    .nullable()
    .optional(),
  /** Optional override of the App's display name. Defaults to "Otterdeploy".
   *  GitHub App names are globally unique, so the UI pre-fills a random one. */
  appName: z.string().min(1).optional(),
  /** GitHub host to create the App on, omit for github.com, or a GHE
   *  hostname (e.g. "github.acme.com") for a self-hosted Enterprise instance.
   *  A hostname (optionally with a port), checked here: any other string went
   *  into the form-action URL, which then failed the output schema, an
   *  untyped 500. */
  host: z
    .string()
    .trim()
    // Blank still means github.com, as the handler has always read it.
    .refine(
      (host) => host === "" || (GITHUB_HOST.test(host) && URL.canParse(`https://${host}/`)),
      "Enter a hostname, like github.acme.com.",
    )
    .optional(),
  returnTo: returnToField,
});

const startManifestOutput = z.object({
  /** Where the UI's auto-submitted form should POST. */
  formActionUrl: z.url(),
  /** JSON string: the value of the form's "manifest" field. */
  manifestJson: z.string(),
});

const disconnectInput = z.object({
  installationId: gitInstallationIdField,
});

const refreshReposInput = z.object({
  installationId: gitInstallationIdField,
});

const refreshReposOutput = z.object({
  /** GitHub's `total_count` for the installation. A successful sync always
   *  yields a real number, so this stays non-null. */
  repoCount: z.number().int().min(0),
});

const listInstallationReposInput = z.object({
  installationId: gitInstallationIdField,
});

const connectGitlabInput = z.object({
  /** Where GitLab is, e.g. `https://git.example.com`. The handler checks it. */
  baseUrl: z.string().trim().min(1).max(300),
  /** A project or group access token with `read_api` and `read_repository`. */
  token: z
    .string()
    .trim()
    .min(1)
    .max(512)
    // It becomes an HTTP header.
    .regex(/^[\x21-\x7e]+$/, "An access token has no spaces or special characters."),
  /** Let this host be on a LAN or VPN address. Installation administrators
   *  only. Applies to this host and nothing else. */
  allowPrivateAddress: z.boolean().default(false),
  /** Replace this connection's token instead of adding a connection. */
  installationId: gitInstallationIdField.optional(),
});

const connectGitlabOutput = z.object({
  installationId: gitInstallationIdField,
  accountLogin: z.string(),
  repoCount: z.number().int().min(0),
});

const connectPublicRepoInput = z.object({
  // Any https:// clone URL: the handler validates + normalizes it.
  // SSH (`git@host:owner/repo.git`) is rejected: we'd need a per-org
  // deploy key to clone, which is its own credentials surface.
  cloneUrl: z.string().min(1),
});

/** A branch to inspect instead of the repo's default. Branch names may hold
 *  `/`; `..`, whitespace and git's other forbidden ref characters are refused
 *  so the name cannot steer the GitHub API path. */
const inspectRefField = z
  .string()
  .max(255)
  .regex(/^[^\s~^:?*[\\]*$/, "Not a branch name")
  .refine((ref) => !ref.includes(".."), "Not a branch name")
  .optional();

const inspectRepoInput = z.object({
  gitRepoId: gitRepoIdField,
  /** Repo-relative path to list. Empty string = root. */
  path: z.string().default(""),
  /** Branch to read; omitted or blank = the repo's default branch. */
  ref: inspectRefField,
});

const listBranchesInput = z.object({
  gitRepoId: gitRepoIdField,
});

const listBranchesOutput = z.object({
  branches: z.array(z.string()),
  defaultBranch: z.string(),
});

const getRepoInput = z.object({
  gitRepoId: gitRepoIdField,
});

const getRepoOutput = z.object({
  fullName: z.string(),
  ref: z.string(),
  defaultBranch: z.string(),
});

const inspectEnvInput = z.object({
  gitRepoId: gitRepoIdField,
  path: z.string().default(""),
  ref: inspectRefField,
});

const inspectEnvOutput = z.object({
  /** Name of a committed real env file (.env, …), or null. Security flag. */
  committedEnv: z.string().nullable(),
  /** Template file the keys came from (.env.example, …), or null. */
  templateFile: z.string().nullable(),
  /** Variable names harvested from the template. */
  keys: z.array(z.string()),
});

const inspectEntrySchema = z.object({
  name: z.string(),
  type: z.enum(["dir", "file"]),
});

const frameworkKindSchema = z
  .enum([
    "next",
    "nuxt",
    "vite",
    "remix",
    "astro",
    "sveltekit",
    "react",
    "vue",
    "express",
    "fastify",
    "hono",
    "nest",
    "node",
    "bun",
    "go",
    "python",
    "rust",
    "ruby",
    "static",
  ])
  .nullable();

const monorepoKindSchema = z
  .enum(["turbo", "nx", "pnpm-workspace", "yarn-workspace", "npm-workspace", "lerna"])
  .nullable();

const inspectRepoOutput = z.object({
  fullName: z.string(),
  path: z.string(),
  entries: z.array(inspectEntrySchema),
  framework: frameworkKindSchema,
  /** `<path>/Dockerfile`, the file a git service at this root builds with by
   *  default, and the ports its final stage EXPOSEs. Null when there is none
   *  (the build falls back to railpack). */
  dockerfile: z.object({ path: z.string(), exposedPorts: z.array(z.number().int()) }).nullable(),
  monorepo: monorepoKindSchema,
  monorepoPackages: z.array(z.string()),
  /** Suggested `buildConfig.watchPatterns` for a workspace app at this path:
   *  its own directory, the directories of the workspace packages it depends on
   *  (transitively), and the root build files. Empty at the repo root. */
  watchPatterns: z.array(z.string()),
});

// ─── GitHub App detail page (get / permissions / resources / delete) ───

const getProviderInput = z.object({ providerId: gitProviderIdField });

const providerDetailSchema = z.object({
  id: gitProviderIdField,
  kind: gitProviderKindSchema,
  displayName: z.string(),
  host: z.string(),
  appSlug: z.string().nullable(),
  externalAppId: z.string().nullable(),
  createdAt: z.date(),
  /** Secrets are never returned. Just whether each is present at rest. */
  secretsConfigured: z.object({
    clientSecret: z.boolean(),
    webhookSecret: z.boolean(),
    privateKey: z.boolean(),
  }),
  installation: gitInstallationViewSchema
    .extend({ permissions: z.record(z.string(), z.string()) })
    .nullable(),
});

const refetchPermissionsInput = z.object({ installationId: gitInstallationIdField });
const refetchPermissionsOutput = z.object({ permissions: z.record(z.string(), z.string()) });

const providerResourcesInput = z.object({ providerId: gitProviderIdField });
const providerResourceSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  projectSlug: z.string(),
  productionBranch: z.string().nullable(),
  repoFullName: z.string(),
});

const deleteProviderInput = z.object({ providerId: gitProviderIdField });

/** GitHub Actions' own `github.repository`, `github.ref_name`, `github.sha`
 *  and `github.event.before`, passed on as they are. From GitLab CI:
 *  `CI_PROJECT_PATH`, `CI_COMMIT_BRANCH`, `CI_COMMIT_SHA` and
 *  `CI_COMMIT_BEFORE_SHA`, with `CI_SERVER_FQDN` as the host. */
const reportPushFields = z.object({
  /** `owner/name`, or a GitLab project's `group/subgroup/name`. */
  repository: z
    .string()
    .max(500)
    .regex(/^[^/\s]+(?:\/[^/\s]+)+$/, 'must be "owner/name"'),
  /** Where the repository is hosted, e.g. `git.example.com`. Needed for a
   *  GitLab repository; without it the report is about GitHub. */
  host: z.string().max(260).refine(isRepoHost, "must be a hostname").optional(),
  /** The branch name, or its full `refs/heads/...` form. */
  branch: z.string().min(1).max(255),
  /** The commit that was pushed: all of it, not a short id. */
  commit: z.string().regex(/^[0-9a-f]{40}$/, "must be the full 40-character commit id"),
  /** What the branch pointed at before. Lets watch patterns skip services this
   *  push did not touch; without it, everything on the branch is built. */
  before: z
    .string()
    .regex(/^[0-9a-f]{40}$/, "must be the full 40-character commit id")
    .optional(),
});

const reportPushInput = reportPushFields.refine(
  (report) => report.host !== undefined || report.repository.split("/").length === 2,
  { path: ["repository"], error: 'must be "owner/name"' },
);

const reportPushOutput = z.object({
  services: z.array(
    z.object({
      project: z.string(),
      service: z.string(),
      /** `deploying`: a build was started. `duplicate`: this commit was already
       *  deployed or is being built. `outdated`: a newer commit was deployed
       *  already. `unchanged`: nothing the service watches was touched. */
      outcome: z.enum(["deploying", "duplicate", "outdated", "unchanged"]),
      deploymentId: z.string().nullable(),
    }),
  ),
});

export const gitContract = {
  // Deploy on push for a control plane GitHub cannot reach: a CI job says what
  // was pushed, and it takes the webhook's path. Safe to repeat.
  reportPush: oc
    .errors({
      NOT_FOUND: {
        status: 404,
        message: "No service this key may deploy builds from that repository" as const,
      },
      COMMIT_NOT_ON_BRANCH: {
        status: 422,
        message: "That commit is not on that branch" as const,
      },
      // The repository's host or the build queue could not be reached. Nothing was started.
      TRY_AGAIN: {
        status: 503,
        message: "The push could not be processed right now" as const,
      },
    })
    // `.route`, not `.meta`: CI calls this one over plain HTTP, at this path.
    .route({ path: `${basePath}/pushes`, tags: [tag], method: "POST" })
    .input(reportPushInput)
    .output(reportPushOutput),
  list: oc
    .meta({ path: `${basePath}/providers`, tag, method: "GET" })
    .input(listGitProvidersInput)
    .output(z.array(gitProviderViewSchema)),
  startConnect: oc
    .errors({
      NOT_CONFIGURED: {
        status: 503,
        message: "GitHub App is not configured on this instance" as const,
      },
    })
    .meta({ path: `${basePath}/connect/start`, tag, method: "POST" })
    .input(startConnectInput)
    .output(startConnectOutput),
  startManifest: oc
    .meta({ path: `${basePath}/connect/manifest`, tag, method: "POST" })
    .input(startManifestInput)
    .output(startManifestOutput),
  disconnect: oc
    .errors({
      NOT_FOUND: { status: 404, message: "Installation not found" as const },
    })
    .meta({
      path: `${basePath}/installations/{installationId}`,
      tag,
      method: "DELETE",
    })
    .input(disconnectInput)
    .output(z.object({ ok: z.boolean() })),
  refreshRepos: oc
    .errors({
      NOT_FOUND: { status: 404, message: "Installation not found" as const },
      NOT_CONFIGURED: {
        status: 503,
        message: "GitHub App is not configured on this instance" as const,
      },
      // GitHub no longer recognizes the installation: the client shows a
      // "Reinstall" action rather than a dead-end error.
      REINSTALL_REQUIRED: {
        status: 409,
        message: "This GitHub installation is no longer valid, reinstall the app" as const,
      },
      // GitLab: the stored token stopped working. Replacing it is the fix.
      TOKEN_REJECTED: { status: 422, message: "GitLab refused the access token" as const },
      UPSTREAM: { status: 502, message: "GitLab could not be reached" as const },
    })
    .meta({
      path: `${basePath}/installations/{installationId}/refresh`,
      tag,
      method: "POST",
    })
    .input(refreshReposInput)
    .output(refreshReposOutput),
  getProvider: oc
    .errors({ NOT_FOUND: { status: 404, message: "Provider not found" as const } })
    .meta({ path: `${basePath}/providers/{providerId}`, tag, method: "GET" })
    .input(getProviderInput)
    .output(providerDetailSchema),
  refetchPermissions: oc
    .errors({
      NOT_FOUND: { status: 404, message: "Installation not found" as const },
      NOT_CONFIGURED: {
        status: 503,
        message: "GitHub App is not configured on this instance" as const,
      },
      REINSTALL_REQUIRED: {
        status: 409,
        message: "This GitHub installation is no longer valid, reinstall the app" as const,
      },
    })
    .meta({
      path: `${basePath}/installations/{installationId}/permissions/refetch`,
      tag,
      method: "POST",
    })
    .input(refetchPermissionsInput)
    .output(refetchPermissionsOutput),
  resources: oc
    .meta({ path: `${basePath}/providers/{providerId}/resources`, tag, method: "GET" })
    .input(providerResourcesInput)
    .output(z.array(providerResourceSchema)),
  deleteProvider: oc
    .errors({ NOT_FOUND: { status: 404, message: "Provider not found" as const } })
    .meta({ path: `${basePath}/providers/{providerId}`, tag, method: "DELETE" })
    .input(deleteProviderInput)
    .output(z.object({ ok: z.boolean() })),
  listRepos: oc
    .errors({
      NOT_FOUND: { status: 404, message: "Installation not found" as const },
    })
    .meta({
      path: `${basePath}/installations/{installationId}/repos`,
      tag,
      method: "GET",
    })
    .input(listInstallationReposInput)
    .output(z.array(gitRepoViewSchema)),
  // Connect a GitLab with a project or group access token, or replace the
  // token of an existing connection. The token is checked before it is stored.
  connectGitlab: oc
    .errors({
      FORBIDDEN: {
        status: 403,
        message: "Only an installation administrator can allow a private address" as const,
      },
      INVALID_URL: { status: 400, message: "That is not a GitLab address" as const },
      NOT_FOUND: { status: 404, message: "Installation not found" as const },
      // Wrong, expired, revoked, or missing a scope or role.
      TOKEN_REJECTED: { status: 422, message: "GitLab refused the access token" as const },
      // The outbound policy refused the host: usually a private address.
      HOST_NOT_ALLOWED: { status: 422, message: "That address is not allowed" as const },
      // One organization connects one GitLab.
      HOST_IN_USE: { status: 409, message: "Another GitLab is connected" as const },
      UPSTREAM: { status: 502, message: "GitLab could not be reached" as const },
    })
    .meta({ path: `${basePath}/connect/gitlab`, tag, method: "POST" })
    .input(connectGitlabInput)
    .output(connectGitlabOutput),
  // Register a public Git URL as a gitRepo row (no installation, no
  // webhook, no token mint). Project-level binding still flows through
  // project.update. This just makes the gitRepoId exist.
  connectPublicRepo: oc
    .errors({
      INVALID_URL: {
        status: 400,
        message: "Clone URL must be an https:// URL" as const,
      },
    })
    .meta({ path: `${basePath}/public-repos`, tag, method: "POST" })
    .input(connectPublicRepoInput)
    .output(gitRepoViewSchema),
  // Walk the bound repo's file tree + detect framework/monorepo signals
  // for the Root Directory picker in the new-resource wizard.
  inspectRepo: oc
    .errors({
      NOT_FOUND: { status: 404, message: "Repo not found" as const },
      UPSTREAM: { status: 502, message: "Upstream error" as const },
      RATE_LIMITED: {
        status: 429,
        message: "GitHub rate-limited the inspection" as const,
      },
      // The repo's GitHub App has no credentials on this install, so nothing
      // can be read through it (was an untyped 500).
      NOT_CONFIGURED: {
        status: 503,
        message: "GitHub App is not configured on this instance" as const,
      },
    })
    .meta({
      path: `${basePath}/repos/{gitRepoId}/inspect`,
      tag,
      method: "POST",
    })
    .input(inspectRepoInput)
    .output(inspectRepoOutput),
  // Branches of the bound repo, for the wizard's branch picker.
  listBranches: oc
    .errors({
      NOT_FOUND: { status: 404, message: "Repo not found" as const },
      UPSTREAM: { status: 502, message: "Upstream error" as const },
      RATE_LIMITED: {
        status: 429,
        message: "GitHub rate-limited the branch listing" as const,
      },
      // The repo's GitHub App has no credentials on this install, so nothing
      // can be read through it (was an untyped 500).
      NOT_CONFIGURED: {
        status: 503,
        message: "GitHub App is not configured on this instance" as const,
      },
    })
    .meta({
      path: `${basePath}/repos/{gitRepoId}/branches`,
      tag,
      method: "GET",
    })
    .input(listBranchesInput)
    .output(listBranchesOutput),
  // Bound repo's name/default branch straight from the DB, no GitHub call,
  // so the binding display never depends on (rate-limitable) inspect.
  getRepo: oc
    .errors({
      NOT_FOUND: { status: 404, message: "Repo not found" as const },
    })
    .meta({
      path: `${basePath}/repos/{gitRepoId}`,
      tag,
      method: "GET",
    })
    .input(getRepoInput)
    .output(getRepoOutput),
  // Detect committed .env (security flag) + harvest keys from .env.example
  // for the new-resource wizard's Variables step.
  inspectEnv: oc
    .errors({
      NOT_FOUND: { status: 404, message: "Repo not found" as const },
      UPSTREAM: { status: 502, message: "Upstream error" as const },
      RATE_LIMITED: {
        status: 429,
        message: "GitHub rate-limited the inspection" as const,
      },
      // The repo's GitHub App has no credentials on this install, so nothing
      // can be read through it (was an untyped 500).
      NOT_CONFIGURED: {
        status: 503,
        message: "GitHub App is not configured on this instance" as const,
      },
    })
    .meta({
      path: `${basePath}/repos/{gitRepoId}/env`,
      tag,
      method: "GET",
    })
    .input(inspectEnvInput)
    .output(inspectEnvOutput),
};
