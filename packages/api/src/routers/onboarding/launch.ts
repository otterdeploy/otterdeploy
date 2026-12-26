import type { OrganizationId, ProjectId } from "@otterdeploy/shared/id";

/**
 * Launch: the guide's confirmed plan becomes a project.
 *
 * Two halves with different costs. Creating the project and saving its
 * manifest is quick and happens in the request: it is what makes the launch
 * real and idempotent. Applying the manifest provisions databases (pulling an
 * image, starting a container) and can outlast a request, so it runs in the
 * background, the same reconcile `project.manifest.applyChange` runs, with its
 * own logger. If the process stops mid-apply the saved manifest still shows on
 * the project as pending changes, and a repeated launch resumes the apply.
 *
 * One project per guide: it carries an `importedFrom` ledger key of
 * `onboarding:<org>`, so a second launch (a double click, a retry after a
 * dropped response) finds the first project instead of creating another.
 */
import { db } from "@otterdeploy/db";
import { project as projectTable } from "@otterdeploy/db/schema";
import { Result, TaggedError } from "better-result";
import { and, eq } from "drizzle-orm";
import { createRequestLogger } from "evlog";

import type { Manifest } from "../../stack/manifest/schema";
import type { LaunchInput } from "./contract";

import { loadManifest, saveManifest } from "../project/manifest";
import { applyManifest } from "../project/manifest-apply";
import { resolveManifestRepo } from "../project/manifest-apply-git";
import { createProject } from "../project/projects";
import { buildLaunchManifest, toProjectSlug } from "./plan";
import { markLaunched } from "./queries";

export class LaunchPlanInvalidError extends TaggedError("LaunchPlanInvalidError")<{
  message: string;
}>() {}
export class LaunchRepoNotFoundError extends TaggedError("LaunchRepoNotFoundError")<{
  message: string;
  repo: string;
}>() {}
export class LaunchSlugConflictError extends TaggedError("LaunchSlugConflictError")<{
  message: string;
}>() {}
export class LaunchApplyFailedError extends TaggedError("LaunchApplyFailedError")<{
  message: string;
}>() {}

export interface LaunchResult {
  projectId: ProjectId;
  projectSlug: string;
  /** True when this call found an earlier launch and returned its project. */
  alreadyLaunched: boolean;
}

type LaunchError =
  | LaunchPlanInvalidError
  | LaunchRepoNotFoundError
  | LaunchSlugConflictError
  | LaunchApplyFailedError;

const ledgerKey = (organizationId: OrganizationId) => `onboarding:${organizationId}`;

async function findLaunchedProject(organizationId: OrganizationId) {
  const [row] = await db
    .select({
      id: projectTable.id,
      slug: projectTable.slug,
      appliedAt: projectTable.lastManifestAppliedAt,
    })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.organizationId, organizationId),
        eq(projectTable.importedFrom, ledgerKey(organizationId)),
      ),
    )
    .limit(1)
    .$withCache(false);
  return row ?? null;
}

/** The background half: apply the saved manifest and log the outcome. Never
 *  rejects; a failed apply is a logged outcome the project page shows as
 *  pending changes, not an unhandled rejection. */
async function applyInBackground(input: {
  projectId: ProjectId;
  organizationId: OrganizationId;
  manifest: Manifest;
  actorUserId: string | null;
}): Promise<void> {
  const log = createRequestLogger({ method: "JOB", path: "onboarding.launch-apply" });
  log.set({ target: { type: "project", id: input.projectId } });
  const applied = await Result.tryPromise({
    try: () =>
      applyManifest({
        projectId: input.projectId,
        organizationId: input.organizationId,
        manifest: input.manifest,
        document: { manifest: input.manifest, environment: undefined },
        environmentId: null,
        actorUserId: input.actorUserId,
        log,
      }),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  log.set({
    launchApply: applied.isOk()
      ? { outcome: "applied", count: applied.value.appliedCount, skipped: applied.value.skipped }
      : { outcome: "failed", reason: applied.error },
  });
  log.emit();
}

/** A launch that created its project but never finished the apply (the
 *  process stopped): apply the manifest it saved. */
async function resumeApply(
  organizationId: OrganizationId,
  projectId: ProjectId,
  actorUserId: string | null,
): Promise<void> {
  const stored = await loadManifest({ projectId, organizationId });
  if (stored.isErr() || !stored.value.manifest) return;
  void applyInBackground({
    projectId,
    organizationId,
    manifest: stored.value.manifest,
    actorUserId,
  });
}

async function createLaunchProject(
  organizationId: OrganizationId,
  plan: LaunchInput,
): Promise<Result<{ id: ProjectId; slug: string } | "raced", LaunchSlugConflictError>> {
  const base = toProjectSlug(plan.projectName);
  let slug = base;
  for (let i = 2; i <= 6; i++) {
    const attempt = await createProject({
      organizationId,
      name: plan.projectName,
      slug,
      importedFrom: ledgerKey(organizationId),
    });
    if (attempt.isOk()) return Result.ok({ id: attempt.value.id, slug: attempt.value.slug });
    slug = `${base}-${i}`.slice(0, 48);
  }
  // A concurrent launch may have won the ledger row.
  if (await findLaunchedProject(organizationId)) return Result.ok("raced");
  return Result.err(
    new LaunchSlugConflictError({ message: `No free project slug near "${base}".` }),
  );
}

export async function launchOnboarding(input: {
  organizationId: OrganizationId;
  plan: LaunchInput;
  actorUserId: string | null;
}): Promise<Result<LaunchResult, LaunchError>> {
  const { organizationId, plan, actorUserId } = input;

  const earlier = await findLaunchedProject(organizationId);
  if (earlier) {
    await markLaunched(organizationId, earlier.id);
    if (!earlier.appliedAt) await resumeApply(organizationId, earlier.id, actorUserId);
    return Result.ok({ projectId: earlier.id, projectSlug: earlier.slug, alreadyLaunched: true });
  }

  // Every repository must already belong to this workspace. An unknown one
  // would be created as an unbuildable service and fail silently later.
  for (const svc of plan.services) {
    if ((await resolveManifestRepo(svc.repo, organizationId)) === null) {
      const message = `${svc.repo} is not connected to this workspace.`;
      return Result.err(new LaunchRepoNotFoundError({ message, repo: svc.repo }));
    }
  }

  // Validate before creating anything; the slug a conflict picks is
  // re-validated below.
  const preflight = buildLaunchManifest(toProjectSlug(plan.projectName), plan);
  if (preflight.isErr()) {
    return Result.err(new LaunchPlanInvalidError({ message: preflight.error.message }));
  }

  const created = await createLaunchProject(organizationId, plan);
  if (created.isErr()) return Result.err(created.error);
  if (created.value === "raced") return launchOnboarding(input);
  const project = created.value;

  const manifest = buildLaunchManifest(project.slug, plan);
  if (manifest.isErr()) {
    return Result.err(new LaunchPlanInvalidError({ message: manifest.error.message }));
  }
  const saved = await saveManifest(
    { projectId: project.id, organizationId },
    { manifest: manifest.value, expectedVersion: 0 },
  );
  if (saved.isErr()) {
    return Result.err(new LaunchApplyFailedError({ message: saved.error.message }));
  }

  await markLaunched(organizationId, project.id);
  void applyInBackground({
    projectId: project.id,
    organizationId,
    manifest: manifest.value,
    actorUserId,
  });
  return Result.ok({ projectId: project.id, projectSlug: project.slug, alreadyLaunched: false });
}
