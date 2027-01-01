/**
 * Service create/update via the existing service handlers. The manifest just
 * decides what to call, so the wire path is identical to the equivalent UI
 * clicks. The per-field patch builders are shared by create + update.
 */
import type {
  DeploymentId,
  GitRepoId,
  OrganizationId,
  ProjectId,
  ProxyRouteId,
  ResourceId,
} from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { idSchema } from "@otterdeploy/shared/id";
import { parseRepoRef } from "@otterdeploy/shared/repo-ref";
import { Result } from "better-result";

import { declaredEnvOf, type ServiceManifest } from "../../stack/manifest";
import { normalizeDomain } from "../service/domain-rules";
import { addServiceDomain, setPrimaryServiceDomain } from "../service/domains";
import { generateServiceDomain, previewGeneratedHost } from "../service/expose";
import {
  bulkSetEnv,
  createService,
  exposeService,
  rollInBackground,
  type RolloutTiming,
  updateService,
} from "../service/handlers";
import { ManifestApplySkipError } from "./errors";
import { resolveManifestPlacement } from "./manifest-apply-placement";
import {
  buildCreateServiceInput,
  buildHealthcheckPatch,
  buildPortsPatch,
  buildResourcesPatch,
  type CreateServiceArgs,
} from "./manifest-apply-service-input";
import { resolveManifestRepo } from "./manifest-repo";
import { requireManifestRepo } from "./manifest-source-switch";

type OrgId = OrganizationId;

/** What a service create/update landed: the resource, and the deployment its
 *  rollout runs under when it started one (null: none of its own). */
export interface ServiceApplied {
  resourceId: ResourceId;
  deploymentId: DeploymentId | null;
}

export async function createServiceFromManifest(
  args: CreateServiceArgs,
): Promise<Result<ServiceApplied, ManifestApplySkipError>> {
  const gitRepoId =
    args.spec.source === "git"
      ? await resolveManifestRepo(args.spec.repo, args.organizationId)
      : null;
  const placement = await resolveManifestPlacement({
    serverName: args.spec.server,
    organizationId: args.organizationId,
    resource: "service",
    name: args.name,
  });
  if (placement.isErr()) return Result.err(placement.error);
  const result = await createService(
    buildCreateServiceInput(args, gitRepoId, placement.value),
    args.log,
  );
  if (result.isErr()) {
    return Result.err(
      new ManifestApplySkipError({
        resource: "service",
        name: args.name,
        reason: `create failed: ${result.error.message}`,
      }),
    );
  }
  // ServiceView.id is a plain string on the wire shape; the row was minted by
  // createId, so branding it back through the boundary validator can't fail.
  return Result.ok({
    resourceId: idSchema.resource.parse(result.value.id),
    deploymentId: result.value.deploymentId,
  });
}

/**
 * Attach manifest-declared public domains to a just-created service, reusing
 * the same handlers the domains UI calls. Order matters: add the custom
 * routes first (they land disabled while the service is still unexposed),
 * then `exposeService` enables them in place: it won't mint a throwaway
 * generated host because real custom routes already exist, and finally pin
 * the operator's chosen primary. Every step's failure becomes a non-fatal
 * skip so a single bad domain never rolls back the created service.
 *
 * A declared domain that IS the platform's generated host for this service
 * goes through `generateServiceDomain`, the "Generate domain" button's path,
 * not `addServiceDomain`. The new-service wizard stages exactly that host when
 * a public port has no hostname of its own, and adding it as a custom domain
 * left a `source = custom` row that nothing else treats as the platform's
 * address: the card kept offering "Generate domain", the row asked for DNS
 * ownership proof of a name we mint, and a later base-domain change could not
 * recognise it.
 */
export async function seedServiceDomains(args: {
  projectId: ProjectId;
  organizationId: OrgId;
  resourceId: ResourceId;
  name: string;
  domains: NonNullable<ServiceManifest["domains"]>;
  log: RequestLogger;
}): Promise<ManifestApplySkipError[]> {
  const skips: ManifestApplySkipError[] = [];
  const ref = {
    projectId: args.projectId,
    organizationId: args.organizationId,
    resourceId: args.resourceId,
  };
  const skip = (reason: string) =>
    skips.push(new ManifestApplySkipError({ resource: "service", name: args.name, reason }));

  const generatedHost = await previewGeneratedHost(ref);
  const isGenerated = (d: { domain: string }) =>
    generatedHost !== null && normalizeDomain(d.domain) === generatedHost;
  let primaryRouteId: ProxyRouteId | null = null;
  for (const d of args.domains) {
    const added = isGenerated(d)
      ? await generateServiceDomain(ref, args.log)
      : await addServiceDomain({ ...ref, domain: d.domain }, args.log);
    if (added.isErr()) {
      skip(`domain ${d.domain} skipped: ${added.error.message}`);
      continue;
    }
    if (d.primary) primaryRouteId = idSchema.proxyRoute.parse(added.value.id);
  }

  // Nothing landed (e.g. no http port → every add failed). Don't expose.
  const routesAdded = primaryRouteId !== null || skips.length < args.domains.length;
  if (!routesAdded) return skips;

  // Routes were just added above, so expose enables them in place and
  // never reaches the sslip fallback. Pass `false` (no silent sslip opt-in);
  // if it ever did, refusing here becomes a non-fatal skip, which is correct.
  const exposed = await exposeService(ref, false, args.log);
  if (exposed.isErr()) {
    skip(`expose skipped: ${exposed.error.message}`);
    return skips;
  }

  if (primaryRouteId) {
    const primed = await setPrimaryServiceDomain({ ...ref, routeId: primaryRouteId }, args.log);
    if (primed.isErr()) skip(`set primary domain skipped: ${primed.error.message}`);
  }
  return skips;
}

interface UpdateServiceArgs {
  projectId: ProjectId;
  organizationId: OrgId;
  name: string;
  resourceId: ResourceId;
  spec: ServiceManifest;
  env: Array<{ key: string; value: string }>;
  /** True when the diff for this service was env-only (synthesized update):
   *  skip the field patch, run just the env reconcile. */
  envOnly?: boolean;
  /** `with-build` when this service's own build runs as part of the deploy:
   *  the writes land, that build rolls them in (see RolloutTiming). */
  rollout?: RolloutTiming;
  log: RequestLogger;
}

/**
 * The git-binding half of an update patch, declared-only throughout: a key the
 * manifest omits is live-managed and must not be written, or every apply of a
 * manifest that simply doesn't mention it would clear the column.
 *
 * Every gate here mirrors one in `stack/manifest/diff-source.ts` diffGitBinding.
 * Keep them in lockstep. A gate that diffs but doesn't apply is invisible at
 * runtime: the pending bar shows the change, Apply reports success, and the
 * identical change is back on the next diff.
 */
function buildGitBindingPatch(spec: ServiceManifest, gitRepoId: GitRepoId | null) {
  if (spec.source !== "git") return {};
  return {
    // `repo` gates the binding triple only. A pre-migration manifest (repo was
    // project-level) omits it and must not clobber the row to null.
    ...(spec.repo !== undefined
      ? {
          gitRepoId,
          branch: spec.branch ?? null,
          imageRepository: spec.imageRepository ?? null,
        }
      : {}),
    ...(spec.previews !== undefined ? { previewsEnabled: spec.previews } : {}),
    // Root directory is gated on its own, NOT behind `repo`: the Source card
    // can move a service between folders in the same repo, and that edit has to
    // apply without a rebinding.
    ...(spec.sourceSubdir !== undefined ? { sourceSubdir: spec.sourceSubdir } : {}),
    ...(spec.build !== undefined ? { buildConfig: spec.build } : {}),
  };
}

const CLEARED_HEALTHCHECK = {
  cmd: null,
  intervalMs: null,
  timeoutMs: null,
  retries: null,
  startMs: null,
};

/** Exported for tests: see {@link buildGitBindingPatch} on why the gates here
 *  have to match the diff's. */
export function buildUpdateServiceInput(
  args: UpdateServiceArgs,
  gitRepoId: GitRepoId | null,
): Parameters<typeof updateService>[0] {
  const patch =
    args.spec.source === "image"
      ? { image: args.spec.image }
      : {/* git: image is builder-managed */};
  return {
    projectId: args.projectId,
    organizationId: args.organizationId,
    resourceId: args.resourceId,
    ...patch,
    ...buildGitBindingPatch(args.spec, gitRepoId),
    command: args.spec.startCommand ?? undefined,
    entrypoint: args.spec.entrypoint ?? undefined,
    replicas: args.spec.replicas,
    ports: buildPortsPatch(args.spec),
    restart: args.spec.restart,
    // `healthcheck: null` declares "none": clear the stored one, so the diff
    // that staged the removal can be applied away.
    healthcheck:
      args.spec.healthcheck === null ? CLEARED_HEALTHCHECK : buildHealthcheckPatch(args.spec),
    resources: buildResourcesPatch(args.spec),
    // Declared-only, matching the diff gates in diff-helpers/diff-source: an
    // omitted key leaves the live value alone. The old `?? null` CLEARED the
    // stored preDeploy/postDeploy/buildConfig on every apply of a manifest
    // that simply didn't mention them.
    ...(args.spec.preDeploy !== undefined ? { preDeploy: args.spec.preDeploy } : {}),
    ...(args.spec.postDeploy !== undefined ? { postDeploy: args.spec.postDeploy } : {}),
    // Git and upload both build; the diff compares `build` for both
    // (diffBuildConfigField), so apply writes it for both.
    ...(args.spec.source !== "image" && args.spec.build !== undefined
      ? { buildConfig: args.spec.build }
      : {}),
  };
}

/** The repository an updated service is bound to. One named with its host that
 *  is not connected stops the update: writing it would clear the binding. */
async function resolveUpdateRepo({
  spec,
  name,
  organizationId,
}: UpdateServiceArgs): Promise<Result<GitRepoId | null, ManifestApplySkipError>> {
  if (spec.source !== "git" || !spec.repo) return Result.ok(null);
  return parseRepoRef(spec.repo)?.host
    ? requireManifestRepo(name, spec.repo, organizationId)
    : Result.ok(await resolveManifestRepo(spec.repo, organizationId));
}

export async function updateServiceFromManifest(
  args: UpdateServiceArgs,
): Promise<Result<ServiceApplied, ManifestApplySkipError>> {
  // Declared-only: no (or empty) declared env means the live env editor owns
  // the keys: skip the reconcile entirely. Passing `[]` here used to WIPE a
  // service's whole live env (and roll the container) whenever any field
  // update applied on a manifest that never declared env.
  const reconcilesEnv = declaredEnvOf(args.spec.env) !== undefined;

  // The env lands FIRST and rolls nothing of its own (only its dependents):
  // the service's one roll below picks it up. The roll now runs in the
  // background; an env write rolling it inline after would
  // race that rollout on the same service.
  if (reconcilesEnv) {
    // Reconcile env wholesale: bulkSetEnv replaces the set with what we pass.
    const envResult = await bulkSetEnv(
      {
        projectId: args.projectId,
        organizationId: args.organizationId,
        resourceId: args.resourceId,
        vars: args.env,
        // Without this the replace re-inserts every key unflagged, so an
        // explicit "mark sensitive" survived only until the next apply (od-w2r).
        secretKeys: args.spec.secrets,
        // Stamps these rows as the manifest's, so a later diff prunes them and
        // leaves an operator's `env set` keys alone (od-y64.8).
        source: "manifest",
        rollout: "with-build",
      },
      args.log,
    );
    if (envResult.isErr()) {
      return Result.err(
        new ManifestApplySkipError({
          resource: "service",
          name: args.name,
          reason: `env reconcile failed: ${envResult.error.message}`,
        }),
      );
    }
  }

  if (!args.envOnly) {
    const gitRepoId = await resolveUpdateRepo(args);
    if (gitRepoId.isErr()) return Result.err(gitRepoId.error);
    const updated = await updateService(
      buildUpdateServiceInput(args, gitRepoId.value),
      args.log,
      args.rollout,
    );
    if (updated.isErr()) {
      return Result.err(
        new ManifestApplySkipError({
          resource: "service",
          name: args.name,
          reason: `update failed: ${updated.error.message}`,
        }),
      );
    }
    return Result.ok({ resourceId: args.resourceId, deploymentId: updated.value.deploymentId });
  }

  // Env-only: the roll the env write deferred, unless a build rolls it.
  if (!reconcilesEnv || args.rollout === "with-build") {
    return Result.ok({ resourceId: args.resourceId, deploymentId: null });
  }
  const rolled = await rollInBackground(args, "env-change", args.log);
  return rolled
    .map((deploymentId) => ({ resourceId: args.resourceId, deploymentId }))
    .mapError(
      (error) =>
        new ManifestApplySkipError({
          resource: "service",
          name: args.name,
          reason: `env reconcile failed: ${error.message}`,
        }),
    );
}
