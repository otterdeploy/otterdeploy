/**
 * Phase runners for the manifest reconciler. Each phase fans its resources out
 * with Promise.all (resources within a phase are independent once the prior
 * phase settled) and folds the results into a PhaseContribution the
 * orchestrator sums. Execution order is owned by applyManifest in
 * ./manifest-apply.
 */
import type {
  DeploymentId,
  EnvironmentId,
  OrganizationId,
  ProjectId,
  ResourceId,
} from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { Result } from "better-result";

import type { EnvironmentScopeInput } from "./queries/resource";

import { type Change, type CurrentState, type Manifest } from "../../stack/manifest";
import { createComposeFromManifest } from "../compose/manifest-reconcile";
import { deleteService } from "../service/handlers";
import { ManifestApplySkipError } from "./errors";
import { createDatabase } from "./manifest-apply-database-create";
import { updateDatabaseFromManifest } from "./manifest-apply-databases";
import { enqueueGitBuild } from "./manifest-apply-git";
import { resolveManifestPlacement } from "./manifest-apply-placement";
import { lookupComposeId, lookupDatabaseId, lookupServiceId } from "./manifest-apply-support";
import { applyPrivate } from "./manifest-private";
import { deleteProjectResource } from "./resources";

type OrgId = OrganizationId;

export interface ApplyContext {
  projectId: ProjectId;
  /** Environment this apply targets. Every resource it CREATES is stamped with
   *  it, and every name-uniqueness check is scoped to it. Otherwise a staging
   *  apply is rejected by production's names. */
  environmentId: EnvironmentId;
  /** The same environment as a full scope, for resolving an EXISTING resource
   *  by name. `environmentId` alone cannot do it: main additionally owns every
   *  row with no environment stamp, which is the `isMain` half of the scope
   *  (see inEnvironmentScope). Carried rather than re-derived so the planner
   *  and the writers cannot disagree about which environment they are in. */
  scope: EnvironmentScopeInput;
  organizationId: OrgId;
  manifest: Manifest;
  current: CurrentState;
  /** Upload-sourced services whose new source the caller sends right after
   *  this apply (`otterdeploy deploy`). Their updates ride that upload's build
   *  instead of rolling the running image first. */
  sourceUploads: ReadonlySet<string>;
  /** The signed-in user who asked for this apply, recorded on the builds it
   *  starts as who triggered them. Null for an API key or no session. */
  actorUserId: string | null;
  log: RequestLogger;
}

export interface GitBuild {
  resourceId: ResourceId;
  name: string;
}

/** An image-service rollout a phase started (off the request). */
export interface StartedRollout {
  name: string;
  resourceId: ResourceId;
  deploymentId: DeploymentId;
}

export interface PhaseContribution {
  applied: number;
  skipped: ManifestApplySkipError[];
  rollouts?: StartedRollout[];
}

// Fold a batch of per-resource Results into a contribution: ok → applied++,
// err → skipped. Nulls (resource without a spec / missing id) are ignored.
function tallyResults(
  results: Array<Result<unknown, ManifestApplySkipError> | null>,
): PhaseContribution {
  let applied = 0;
  const skipped: ManifestApplySkipError[] = [];
  for (const r of results) {
    if (!r) continue;
    if (r.isOk()) applied += 1;
    else skipped.push(r.error);
  }
  return { applied, skipped };
}

export async function runDatabaseCreates(
  ctx: ApplyContext,
  changes: Change[],
): Promise<PhaseContribution> {
  const results = await Promise.all(
    changes.flatMap((change) => {
      const spec = ctx.manifest.databases[change.name];
      if (!spec) return [];
      return [
        createDatabase({
          projectId: ctx.projectId,
          environmentId: ctx.environmentId,
          scope: ctx.scope,
          organizationId: ctx.organizationId,
          name: change.name,
          spec,
          log: ctx.log,
        }),
      ];
    }),
  );
  return tallyResults(results);
}

export async function runComposeCreates(
  ctx: ApplyContext,
  changes: Change[],
): Promise<PhaseContribution> {
  const results = await Promise.all(
    changes.map(async (change) => {
      const spec = ctx.manifest.composes[change.name];
      if (!spec) return null;
      const applyChildren = async (id: ResourceId) => {
        for (const [child, entry] of Object.entries(spec.services ?? {})) {
          const saved = await applyPrivate(ctx, change.name, id, entry, { child });
          if (saved.isErr()) return saved;
        }
        return Result.ok(undefined);
      };
      if (change.kind === "update") {
        const id = await lookupComposeId(ctx.projectId, change.name, ctx.scope);
        if (!id)
          return Result.err(
            new ManifestApplySkipError({
              resource: "compose",
              name: change.name,
              reason: "Stack no longer exists",
            }),
          );
        return applyChildren(id);
      }
      // A stack names ONE machine and every child is seeded onto it: the
      // children reach each other over the project network, so splitting one
      // across boxes is a mesh question rather than an install-form default.
      const placement = await resolveManifestPlacement({
        serverName: spec.server,
        organizationId: ctx.organizationId,
        resource: "compose",
        name: change.name,
      });
      if (placement.isErr()) return Result.err(placement.error);
      return createComposeFromManifest({
        projectId: ctx.projectId,
        environmentId: ctx.environmentId,
        organizationId: ctx.organizationId,
        name: change.name,
        spec,
        placementServerId: placement.value,
        log: ctx.log,
      });
    }),
  );
  return tallyResults(results);
}

// ── 5. Database updates ────────────────────────────────────────────────
export async function runDatabaseUpdates(
  ctx: ApplyContext,
  changes: Change[],
): Promise<PhaseContribution> {
  const results = await Promise.all(
    changes.map(async (change) => {
      const spec = ctx.manifest.databases[change.name];
      const existingId = await lookupDatabaseId(ctx.projectId, change.name, ctx.scope);
      if (!spec || !existingId) return null;
      return updateDatabaseFromManifest({
        projectId: ctx.projectId,
        organizationId: ctx.organizationId,
        name: change.name,
        resourceId: existingId,
        spec,
        currentExtraEnv: ctx.current.databases[change.name]?.extraEnv ?? {},
        currentPublicEnabled: ctx.current.databases[change.name]?.publicEnabled ?? false,
        currentHost: ctx.current.databases[change.name]?.host ?? null,
        declaredHost: "host" in spec ? spec.host : undefined,
        currentServer: ctx.current.databases[change.name]?.server ?? null,
        log: ctx.log,
      });
    }),
  );
  return tallyResults(results);
}

export async function runServiceDeletes(
  ctx: ApplyContext,
  changes: Change[],
): Promise<PhaseContribution> {
  const results = await Promise.all(
    changes.map(async (change) => {
      const existingId = await lookupServiceId(ctx.projectId, change.name, ctx.scope);
      if (!existingId) return null;
      const result = await deleteService(
        { projectId: ctx.projectId, organizationId: ctx.organizationId, resourceId: existingId },
        ctx.log,
      );
      return { name: change.name, result };
    }),
  );
  let applied = 0;
  const skipped: ManifestApplySkipError[] = [];
  for (const r of results) {
    if (!r) continue;
    if (r.result.isOk()) applied += 1;
    else
      skipped.push(
        new ManifestApplySkipError({
          resource: "service",
          name: r.name,
          reason: `delete failed: ${r.result.error.name}`,
        }),
      );
  }
  return { applied, skipped };
}

// ── 7. Database deletes ────────────────────────────────────────────────
// Full teardown via deleteProjectResource: proxy routes, the runtime
// container, the row, and a caddy reconcile. A bare row delete here used to
// leak the container, and the leftover name 409'd every later re-create.
export async function runDatabaseDeletes(
  ctx: ApplyContext,
  changes: Change[],
): Promise<PhaseContribution> {
  const results = await Promise.all(
    changes.map(async (change) => {
      const existingId = await lookupDatabaseId(ctx.projectId, change.name, ctx.scope);
      if (!existingId) return null;
      const result = await deleteProjectResource(
        { projectId: ctx.projectId, organizationId: ctx.organizationId, resourceId: existingId },
        ctx.log,
      );
      return { name: change.name, result };
    }),
  );
  let applied = 0;
  const skipped: ManifestApplySkipError[] = [];
  for (const r of results) {
    if (!r) continue;
    if (r.result.isOk()) applied += 1;
    else
      skipped.push(
        new ManifestApplySkipError({
          resource: "database",
          name: r.name,
          reason: `delete failed: ${r.result.error.name}`,
        }),
      );
  }
  return { applied, skipped };
}

// ── Enqueue builds for git-sourced services ─────────────────────────────
// Called by the service phases the moment a create/update lands (never
// deferred to the end of the apply, where anything that aborted the apply in
// between stranded a created service with no build), and once more at the end
// for a service whose first build never started (see unbuiltGitServices).
export async function runGitBuilds(
  ctx: ApplyContext,
  gitBuilds: GitBuild[],
): Promise<ManifestApplySkipError[]> {
  const buildResults = await Promise.all(
    gitBuilds.map(async (b) => ({
      name: b.name,
      enqueued: await enqueueGitBuild({
        projectId: ctx.projectId,
        organizationId: ctx.organizationId,
        resourceId: b.resourceId,
        // Apply only ever builds a service that has not built yet: one it just
        // created, or one still on its placeholder image.
        reason: "create",
        triggeredByUserId: ctx.actorUserId,
        log: ctx.log,
      }),
    })),
  );
  const skipped: ManifestApplySkipError[] = [];
  for (const { name, enqueued } of buildResults) {
    if (enqueued.isErr()) {
      skipped.push(
        new ManifestApplySkipError({
          resource: "service",
          name,
          reason: `created but build not started: ${enqueued.error}`,
        }),
      );
    }
  }
  return skipped;
}
