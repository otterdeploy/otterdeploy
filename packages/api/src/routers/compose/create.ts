/**
 * Compose `create` orchestration. Extracted from index.ts so the oRPC handler
 * stays a thin Result→error translation. The one-shot twin of the staged
 * manifest path in manifest-reconcile.ts. See docs/designs/compose.md.
 */
import type { ComposeFile, ComposeServiceSummary } from "@otterdeploy/shared/compose";
import type {
  EnvironmentId,
  GitRepoId,
  OrganizationId,
  ProjectId,
  ResourceId,
  ServerId,
} from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { ID_PREFIX, zId } from "@otterdeploy/shared/id";
import { Result } from "better-result";

import { resolveRepoCloneBinding } from "../../git/repo-binding";
import { resolveBranchHead } from "../../git/repo-host";
import { resolveRuntimeScope } from "../../lib/environment/runtime-scope";
import { scopeSuffix } from "../../lib/environment/scoping";
import { resolveRunPlacementSeed } from "../../lib/placement-seed";
import { getProjectInOrg } from "../project/queries";
import { resolveNewResourceEnvironment } from "../project/queries/new-resource-environment";
import { isUniqueViolation } from "../project/views";
import { enqueueComposeBuild } from "./build-trigger";
import { composeCreateVariables, createInlineCompose } from "./create-inline";
import { createComposeRecord } from "./queries";
import { parseGitHubUrl, stackNameFor } from "./util";

export type ComposeProject = NonNullable<Awaited<ReturnType<typeof getProjectInOrg>>>;

export interface ComposeCreateInput {
  projectId: ProjectId;
  /** Environment the stack is created in. Omitted = the project's main one. */
  environmentId?: EnvironmentId;
  name?: string;
  source: "inline" | "git";
  composeContent?: string;
  files?: ComposeFile[];
  gitRepoId?: string;
  gitRepoUrl?: string;
  gitRef?: string;
  composePath?: string;
  sourceSubdir?: string;
  variables: Array<{ key: string; value: string; secret?: boolean }>;
  exposed: Array<{ service: string; port: number; domain?: string }>;
  /** Server every child of this stack is seeded onto. See the contract. */
  placementServerId?: string | null;
  deploy: boolean;
}

/**
 * Where a new stack lands: its environment, and the suffix that environment
 * adds to the stack name. The stack name is global and every child container
 * and named volume derives from it, so a non-main environment's stack has to
 * carry the suffix or it would claim production's volumes (or fail on
 * production's name). Main has no suffix, so its stacks keep the names they
 * have. The same rule the manifest apply follows (manifest-reconcile.ts).
 */
export interface ComposeCreateTarget {
  environmentId: EnvironmentId | null;
  stackSuffix: string;
}

export interface ExposedSeed {
  service: string;
  port: number;
  domain: string;
}

export interface ComposeCreateOutput {
  resourceId: ResourceId;
  services: ComposeServiceSummary[];
  warnings: string[];
  deploy: { ok: boolean; error: string | null; status: string };
}

/** Translation targets for the oRPC handler: kept structural so the handler
 *  owns the wire-level error codes (NOT_FOUND / CONFLICT / INVALID_INPUT). */
export type ComposeCreateFailure =
  | { reason: "not_found" }
  | { reason: "conflict" }
  | { reason: "invalid"; message: string };

const invalid = (message: string): ComposeCreateFailure => ({ reason: "invalid", message });

/** The contract carries `gitRepoId` as a plain string; parse it to the branded
 *  id at this boundary (also canonicalizing a legacy "gitrepo_" spelling). */
const gitRepoIdSchema = zId(ID_PREFIX.gitRepo);

/** Git source: build the stack from a bound repo (private-capable via the
 *  GitHub App installation) or, legacy, a pasted public URL. */
async function createGitCompose(
  input: ComposeCreateInput,
  organizationId: OrganizationId,
  project: ComposeProject,
  target: ComposeCreateTarget,
  exposed: ExposedSeed[],
  placementServerId: ServerId | null,
): Promise<Result<ComposeCreateOutput, ComposeCreateFailure>> {
  // Prefer the bound repo (repo picker). Resolves owner/repo + installation so
  // private repos clone with a token. Fall back to a pasted public URL.
  let owner: string;
  let repoName: string;
  let cloneUrl: string;
  let gitRepoId: GitRepoId | null = null;
  let installationId: string | null = null;

  const boundRepoId = input.gitRepoId?.trim();
  if (boundRepoId) {
    const parsedRepoId = gitRepoIdSchema.safeParse(boundRepoId);
    if (!parsedRepoId.success) {
      return Result.err(invalid(`"${boundRepoId}" is not a repository id`));
    }
    const bound = await Result.tryPromise({
      try: () => resolveRepoCloneBinding(parsedRepoId.data, organizationId),
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    });
    if (bound.isErr()) return Result.err(invalid(bound.error));
    owner = bound.value.owner;
    repoName = bound.value.repo;
    cloneUrl = bound.value.cloneUrl;
    gitRepoId = bound.value.gitRepoId;
    installationId = bound.value.githubInstallationId;
  } else {
    const gh = parseGitHubUrl(input.gitRepoUrl ?? "");
    if (!gh) {
      return Result.err(
        invalid(
          "Pick a repository, or enter a public GitHub URL like https://github.com/owner/repo",
        ),
      );
    }
    owner = gh.owner;
    repoName = gh.repo;
    cloneUrl = gh.cloneUrl;
  }

  // Name from the user, else the repo name.
  const name = input.name?.trim() || repoName;
  const stackName = stackNameFor(project.slug, `${name}${target.stackSuffix}`);
  const branch = input.gitRef?.trim() || "main";
  const headRes = await Result.tryPromise({
    try: () => resolveBranchHead(installationId, owner, repoName, branch),
    catch: (e) => (e instanceof Error ? e.message : String(e)),
  });
  if (headRes.isErr()) {
    return Result.err(
      invalid(`Couldn't resolve ${branch} on ${owner}/${repoName}: ${headRes.error}`),
    );
  }
  const ref = `refs/heads/${branch}`;

  const created = await Result.tryPromise({
    try: () =>
      createComposeRecord({
        projectId: input.projectId,
        // The environment the caller asked for (main when omitted), like every
        // other create path. This used to be the project's main environment
        // whatever was asked for.
        environmentId: target.environmentId,
        name,
        source: "git",
        composeContent: null,
        gitRepoId,
        gitRepoUrl: cloneUrl,
        gitRef: ref,
        // null → the build worker auto-detects common compose file names.
        composePath: input.composePath?.trim() || null,
        sourceSubdir: input.sourceSubdir?.trim() || null,
        stackName,
        services: [],
        exposed,
        placementServerId,
        variables: composeCreateVariables(input),
      }),
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
  if (created.isErr()) {
    if (isUniqueViolation(created.error)) return Result.err({ reason: "conflict" });
    throw created.error;
  }

  await enqueueComposeBuild({
    organizationId,
    projectId: input.projectId,
    resourceId: created.value.resource.id,
    gitRepoUrl: cloneUrl,
    gitRef: ref,
    // Real binding id when picked (drives the private clone in the builder);
    // null for a legacy public-URL stack.
    gitRepoId,
    reason: "create",
    head: headRes.value,
  });

  return Result.ok({
    resourceId: created.value.resource.id,
    services: [],
    warnings: [],
    deploy: { ok: true, error: null, status: "building" },
  });
}

/**
 * Create a `type: compose` resource (inline or git) and, for inline stacks,
 * deploy it immediately. Returns a structural failure the oRPC handler maps to
 * the right wire error.
 */
export async function createComposeResource(args: {
  input: ComposeCreateInput;
  organizationId: OrganizationId;
  log: RequestLogger;
}): Promise<Result<ComposeCreateOutput, ComposeCreateFailure>> {
  const { input, organizationId, log } = args;

  const project = await getProjectInOrg({ projectId: input.projectId, organizationId });
  if (!project) return Result.err({ reason: "not_found" });

  // Validated before anything is written: at deploy an unresolvable pin
  // degrades to "schedule anywhere", which would silently ignore the machine
  // the operator picked in the install form. See lib/placement-seed.ts.
  const placement = await resolveRunPlacementSeed({
    serverId: input.placementServerId,
    organizationId,
  });
  if (placement.isErr()) return Result.err(invalid(placement.error.message));

  const environment = await resolveNewResourceEnvironment(input.projectId, input.environmentId);
  if (environment.isErr()) return Result.err(invalid(environment.error.message));
  const target: ComposeCreateTarget = {
    environmentId: environment.value,
    stackSuffix: scopeSuffix(
      await resolveRuntimeScope({ projectId: input.projectId, environmentId: environment.value }),
    ),
  };

  const exposed: ExposedSeed[] = input.exposed.map((e) => ({
    service: e.service,
    port: e.port,
    domain: e.domain ?? "",
  }));

  return input.source === "git"
    ? createGitCompose(input, organizationId, project, target, exposed, placement.value)
    : createInlineCompose(input, project, target, exposed, placement.value, log);
}
