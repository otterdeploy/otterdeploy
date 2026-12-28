import type { DeploymentId, ProjectId, ResourceId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { hasPrefix, ID_PREFIX } from "@otterdeploy/shared/id";
import { resourceDir, type ResourceRef } from "@otterdeploy/shared/paths";
import { Result } from "better-result";
/**
 * Deploy a `type: compose` resource: parse the stored file → resolve each
 * service's env against the stack's own variables over the project bag →
 * build a `SwarmServiceSpec` per service → apply the whole set as one stack
 * via `deployComposeStack`, with a single deployment row tracking the rollout.
 *
 * v1 handles image-only stacks. Services with a `build:` context need the
 * builder (Phase 3) and are rejected with a clear error until then. See
 * docs/designs/compose.md.
 */

import { reconcile } from "../../caddy";
import { deleteProxyRoutesByResource } from "../../caddy/queries";
import { materializeComposeFiles } from "../../lib/compose-materialize";
import { createStackDeployLog } from "../../lib/deploy-log";
import { parseCompose } from "../../stack/compose";
import { insertDeployment, markDeploymentFailed } from "../project/deployments";
import { getProjectById } from "../project/queries";
import { finalizeStackDeployment } from "./deploy-finalize";
import { interpolate, interpolateFile } from "./env";
import {
  applyEnvFiles,
  type EnvFileHome,
  type EnvFileOutcome,
  missingEnvFilesMessage,
} from "./env-files";
import { loadManifestServiceEnv } from "./manifest-service-env";
import { type ComposeRecord, getComposeRecord, stackHostBindGrants } from "./queries";
import { reconcileStackServices } from "./reconcile";
import { stageGitStackBinds } from "./repo-binds";
import { loadStackInterpolationVars, shadowedProjectKeysNotes } from "./stack-env";
import { stackServiceImage } from "./stack-image";
import { resolveVaultInProjectVars } from "./vault-project-vars";

class ComposeDeployError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComposeDeployError";
  }
}

/** Message for an empty-content deploy. A git stack shouldn't reach a direct
 *  deploy (it goes through the builder), so empty content there means its first
 *  build hasn't finished, point the user at redeploy rather than "empty file". */
function emptyContentError(source: string): ComposeDeployError {
  return new ComposeDeployError(
    source === "git"
      ? "This git stack hasn't finished its first build yet. Redeploy to build it."
      : "Compose file is empty",
  );
}

export interface ComposeDeployResult {
  /** running = all services rolled out; partial = some failed; failed = none. */
  status: "running" | "partial" | "failed";
  deployed: number;
  /** Compose service names that failed to roll out. */
  failed: string[];
}

/**
 * Multi-file inline stack: write the file tree to disk so bind-mounted scripts
 * resolve and env_file targets are readable (see applyEnvFiles). Single-file /
 * git stacks carry no `files` and return undefined. The returned absolute dir
 * is where bind sources resolve (reconcile-map).
 */
async function materializeInlineTree(
  record: ComposeRecord,
  ref: ResourceRef,
  projectVars: Record<string, string>,
): Promise<{ stackDir: string | undefined; missing: string[] }> {
  if (record.compose.files.length === 0) return { stackDir: undefined, missing: [] };
  // Only files that asked for it (ComposeFile.interpolate) get `${VAR}`
  // resolved. Doing it to every file would empty the `${HOME}` out of a
  // bind-mounted shell script, which `docker compose` never does either.
  //
  // Unresolved refs are collected rather than left to render empty. A config
  // file is not env: a service reading `authSecret: ""` fails deep inside its
  // own startup with a message about ITS schema, so the operator learns their
  // variable was blank from a stack trace in someone else's product. Worse,
  // some keys (an encryption key, a signing secret) don't fail at all: they
  // produce a silently insecure install. Refusing the deploy names the
  // variable instead. See NETBIRD_AUTH_SECRET, which crash-looped exactly
  // this way.
  const missing = new Set<string>();
  const files = record.compose.files.map((f) =>
    f.interpolate ? { ...f, content: interpolateFile(f.content, projectVars, missing) } : f,
  );
  if (missing.size > 0) return { stackDir: undefined, missing: [...missing].sort() };
  const stackDir = await materializeComposeFiles(files, resourceDir(ref));
  return { stackDir, missing: [] };
}

interface StagedStackFiles {
  stackDir: string | undefined;
  envNotes: string[];
  repoBindSources: ReadonlySet<string> | undefined;
}

/**
 * Lay down what the stack reads from disk: the inline file tree (refusing a
 * config file whose `${VAR}` has no value), then each service's env_file.
 */
async function stageStackFiles(
  record: ComposeRecord,
  parsed: Parameters<typeof applyEnvFiles>[0],
  ref: ResourceRef,
  vars: { projectVars: Record<string, string>; sourceDir: string | undefined },
): Promise<Result<StagedStackFiles, ComposeDeployError>> {
  const materialized = await materializeInlineTree(record, ref, vars.projectVars);
  if (materialized.missing.length > 0) {
    return Result.err(
      new ComposeDeployError(
        `These stack variables have no value, and this stack's config files need them: ` +
          `${materialized.missing.join(", ")}. Set them under Variables, then redeploy.`,
      ),
    );
  }
  const home: EnvFileHome = record.compose.source === "git" ? "repo" : "stack files";
  const envFiles = await mergeEnvFiles(
    home,
    parsed,
    { stackDir: materialized.stackDir, sourceDir: vars.sourceDir },
    vars.projectVars,
  );
  if (envFiles.missing.length > 0) {
    return Result.err(new ComposeDeployError(missingEnvFilesMessage(envFiles.missing, home)));
  }
  // A git stack's bind sources live in the build checkout, which is deleted
  // when the build ends: copy them somewhere that outlives it. A deploy with
  // no checkout (a variable change) creates no child, and binds are seeded
  // only when a child is created, so it has nothing to stage.
  if (home !== "repo" || !vars.sourceDir) {
    const { stackDir } = materialized;
    return Result.ok({ stackDir, envNotes: envFiles.notes, repoBindSources: undefined });
  }
  const binds = await stageGitStackBinds(parsed, vars.sourceDir, ref);
  if (binds.isErr()) return Result.err(new ComposeDeployError(binds.error.message));
  const { stackDir, notes, sources } = binds.value;
  return Result.ok({ stackDir, envNotes: [...envFiles.notes, ...notes], repoBindSources: sources });
}

/**
 * Merge each service's env_file under its env, from wherever this deploy can
 * see the stack's files: the inline tree, or the git build checkout the
 * builder passed in. A git stack rolled WITHOUT a build (a variable change)
 * has no checkout to read, and needs none: env is seeded once, when a child
 * is created, which only a build of a changed file can cause.
 */
async function mergeEnvFiles(
  home: EnvFileHome,
  parsed: Parameters<typeof applyEnvFiles>[0],
  dirs: { stackDir: string | undefined; sourceDir: string | undefined },
  stackVars: Record<string, string>,
): Promise<EnvFileOutcome> {
  if (home === "stack files") {
    return applyEnvFiles(parsed, { dir: dirs.stackDir, home, stackVars });
  }
  if (!dirs.sourceDir) return { notes: [], missing: [] };
  return applyEnvFiles(parsed, { dir: dirs.sourceDir, home, stackVars });
}

export async function deployCompose(
  input: {
    projectId: ProjectId;
    resourceId: ResourceId;
    /** Reuse an existing build deployment instead of opening a new one. The
     *  build worker passes its own; the caller then owns status transitions. */
    deploymentId?: DeploymentId;
    /** A git stack's compose-file directory in the build checkout, where its
     *  env_file targets resolve. Passed by the build worker only. */
    sourceDir?: string;
  },
  reason: "create" | "redeploy" | "env-change",
  rlog?: RequestLogger,
): Promise<Result<ComposeDeployResult, ComposeDeployError>> {
  const ownsDeployment = !input.deploymentId;
  const record = await getComposeRecord(input.projectId, input.resourceId);
  if (!record) {
    return Result.err(new ComposeDeployError("Compose resource not found"));
  }
  const project = await getProjectById(input.projectId);
  if (!project) {
    return Result.err(new ComposeDeployError("Project not found"));
  }
  // Narrow the row's plain-string org id to the branded type with a real
  // runtime check (ids are minted as `org_…`) instead of an assertion.
  const organizationId = project.organizationId;
  if (!hasPrefix(organizationId, ID_PREFIX.organization)) {
    return Result.err(new ComposeDeployError("Project has a malformed organization id"));
  }

  // Invariant: only inline stacks reach a direct deploy. Git stacks always go
  // through the build worker (compose/index.ts redeploy + create, and
  // manifest-reconcile), which clones, builds, and persists `composeContent`
  // before deploying. So empty content here means a git stack slipped through
  // (e.g. a build that never finished). Surface it as such, not "empty file".
  const content = record.compose.composeContent;
  if (!content) {
    return Result.err(emptyContentError(record.compose.source));
  }

  const parsed = parseCompose(content);
  if (parsed.isErr()) {
    return Result.err(new ComposeDeployError(parsed.error.message));
  }

  // The stack's own variables over the project bag of the stack's environment
  // (an unstamped stack is main's, the resolver's rule). Narrowest scope wins,
  // so a stack never reads a value another stack's install wrote under the
  // same generic name. See stack-env.ts.
  const stackVars = await loadStackInterpolationVars({
    projectId: input.projectId,
    environmentId: record.resource.environmentId ?? project.environmentId,
    stackResourceId: input.resourceId,
  });
  // A vault token inside a variable's VALUE would otherwise be inlined
  // verbatim into image/command/ports: compose's `${VAR}` regex does not
  // match `${{vault…}}`, and these fields never reach resolveServiceEnv.
  // See vault-project-vars.ts (od-i3p).
  const projectVars = await resolveVaultInProjectVars(stackVars.vars, organizationId, rlog);

  // The stack's on-disk home is env-keyed (null environmentId = main env).
  const staged = await stageStackFiles(
    record,
    parsed.value,
    {
      organizationId,
      projectId: input.projectId,
      environmentId: record.resource.environmentId ?? null,
      resourceId: input.resourceId,
    },
    { projectVars, sourceDir: input.sourceDir },
  );
  if (staged.isErr()) return Result.err(staged.error);
  const { stackDir, envNotes, repoBindSources } = staged.value;

  // `build:` services need an image the build worker produced. Resolve each
  // service's image from `image:` or the builder's `builtImages` map, then
  // apply compose `${VAR:-default}` interpolation (the `image:` field uses it
  // too, not just env). A service with no image yet hasn't been built.
  const builtImages = record.compose.builtImages;
  const resolveImage = (svc: { name: string; image: string | null }) => {
    const raw = stackServiceImage(svc, builtImages[svc.name]);
    return raw ? interpolate(raw, projectVars) : null;
  };
  const unbuilt = parsed.value.services.filter((s) => !resolveImage(s));
  if (unbuilt.length > 0) {
    return Result.err(
      new ComposeDeployError(
        `These services have no image yet (build not finished?): ${unbuilt
          .map((s) => s.name)
          .join(", ")}`,
      ),
    );
  }

  // Stack-level deployment row: tracks the rollout as a whole (and is the row
  // the build worker owns for git stacks). Each service ALSO gets its own
  // deployment row inside the reconcile, for per-service history + logs.
  // Direct deploys start at "pending", not "building". An image-only stack
  // never builds anything, and the UI renders the states differently.
  const depId =
    input.deploymentId ??
    (
      await insertDeployment({
        resourceId: input.resourceId,
        image: record.compose.stackName,
        reason,
        status: "pending",
        snapshot: { compose: content, services: record.compose.services },
      })
    ).id;

  // Scrollback + live tail for the stack deployment. The builder already logs
  // to this row for git/build stacks; the direct path used to write nothing,
  // leaving the deployment's log view empty.
  const dlog = createStackDeployLog(depId);
  try {
    dlog.line(
      `Deploying stack ${record.compose.stackName}: ${parsed.value.services.length} service(s), reason: ${reason}`,
    );
    if (stackDir) {
      dlog.line(`Materialized ${record.compose.files.length} inline file(s) to ${stackDir}`);
    }
    // Not an error: the stack's own value is the one it should use. Said out
    // loud because the same name on the project page no longer reaches it.
    const notes = [...shadowedProjectKeysNotes(stackVars.shadowedProjectKeys), ...envNotes];
    for (const note of notes) dlog.line(note);

    // Materialize each compose service as a real service_resource owned by the
    // stack, then deploy each via the normal per-service path. This is what makes
    // logs / variables / settings / public-private work per service unchanged.
    //
    // Seed-only exposure: `record.compose.exposed` is the wizard/manifest's
    // one-time selection of which compose services should start out public,
    // never edited after create (there is no stack-level "Save exposures"
    // path anymore; public exposure is owned exclusively by each child
    // service's own Settings tab). reconcileStackServices applies this seed
    // via the normal per-service `exposeService` primitive, ONLY the first
    // time each service is materialized, so it never overwrites an operator's
    // later imperative expose/unexpose. An entry's `domain` (when the
    // wizard/manifest named one) is the public host the seed publishes at,
    // and its `port` the container port the route fronts: a service whose
    // file declares no `ports:` gets that port declared on create, which is
    // what lets the seed expose it at all.
    const exposedSeeds = new Map(record.compose.exposed.map((e) => [e.service, e]));
    // The manifest's per-child env, layered over the file's defaults the first
    // time each child materializes. See manifest-service-env.ts (od-uhot).
    const manifestServiceEnv = await loadManifestServiceEnv(
      input.projectId,
      organizationId,
      record.resource.name,
    );

    const reconciled = await Result.tryPromise({
      try: () =>
        reconcileStackServices(
          parsed.value,
          {
            projectId: input.projectId,
            organizationId,
            exposedSeeds,
            manifestServiceEnv,
            stackResourceId: input.resourceId,
            placementServerId: record.resource.placementServerId ?? null,
            projectSlug: project.slug,
            stackName: record.compose.stackName,
            projectVars,
            builtImages,
            stackDir,
            repoBindSources,
            // From the stack's row, written only by the install-admin grant
            // . Never from the file, which a member controls.
            hostBindGrants: stackHostBindGrants(record.compose),
            deployLog: (line) => dlog.line(line),
          },
          reason,
          rlog,
        ),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    });

    if (reconciled.isErr()) {
      dlog.line(`Stack deploy failed: ${reconciled.error.message}`);
      if (ownsDeployment) await markDeploymentFailed(depId, reconciled.error.message);
      return Result.err(new ComposeDeployError(reconciled.error.message));
    }

    const { deployed, failed } = reconciled.value;
    const status = await finalizeStackDeployment({
      depId,
      ownsDeployment,
      deployed,
      failed,
      total: parsed.value.services.length,
      log: (line) => dlog.line(line),
    });

    return Result.ok({ status, deployed, failed });
  } finally {
    await dlog.close();
  }
}

/** Drop a stack's routes + re-render Caddy (used on stack delete, cleans up
 *  both the child services' own routes and any legacy stack-level route a
 *  pre-migration exposure left behind). */
export async function removeComposeDomains(resourceId: ResourceId): Promise<void> {
  await deleteProxyRoutesByResource(resourceId);
  await reconcile();
}
