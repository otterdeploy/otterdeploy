/**
 * Moving a service to another host in place: from a GitHub repository to one on
 * the connected GitLab, or back.
 *
 * The running version was built from code, not from a host, so it stays as it
 * is. Only the binding changes, and the next push or Deploy builds from the new
 * place. That is what makes the move safe to do on a live service, and to undo:
 * the service row, and with it its variables, volumes, domains and history, is
 * never replaced, and its container is not touched.
 *
 * Nothing else may ride along: a change that also edits, say, a port goes the
 * ordinary way, and rolls.
 */
import type { GitRepoId, OrganizationId, ProjectId, ResourceId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { parseRepoRef } from "@otterdeploy/shared/repo-ref";
import { Result } from "better-result";
import * as z from "zod";

import type { Change, ServiceManifest } from "../../stack/manifest";
import type { ServiceApplied } from "./manifest-apply-services";

import { updateService } from "../service/handlers";
import { ManifestApplySkipError } from "./errors";
import { resolveManifestRepo } from "./manifest-repo";

const repoMove = z.strictObject({
  repo: z.object({ from: z.string(), to: z.string() }),
  branch: z.unknown().optional(),
});

/** Is this update a move between hosts and nothing but that? */
export function movesHostOnly(change: Change): boolean {
  if (change.kind !== "update" || change.resource !== "service") return false;
  if (change.details?.hasEnvChanges) return false;
  const moved = repoMove.safeParse(change.details?.fields);
  if (!moved.success) return false;
  const { from, to } = moved.data.repo;
  return (parseRepoRef(from)?.host ?? null) !== (parseRepoRef(to)?.host ?? null);
}

/** The repository a service is to build from, or why it cannot. A name that
 *  resolves to nothing must not clear the binding the service has. */
export async function requireManifestRepo(
  name: string,
  repo: string,
  organizationId: OrganizationId,
): Promise<Result<GitRepoId, ManifestApplySkipError>> {
  const gitRepoId = await resolveManifestRepo(repo, organizationId);
  if (gitRepoId) return Result.ok(gitRepoId);
  return Result.err(
    new ManifestApplySkipError({
      resource: "service",
      name,
      reason: `${repo} is not connected to this workspace. Connect it, or sync its connection, in Workspace → Git providers`,
    }),
  );
}

export async function switchServiceHost(args: {
  projectId: ProjectId;
  organizationId: OrganizationId;
  resourceId: ResourceId;
  name: string;
  spec: ServiceManifest;
  log: RequestLogger;
}): Promise<Result<ServiceApplied, ManifestApplySkipError>> {
  const { projectId, organizationId, resourceId, name, spec, log } = args;
  if (spec.source !== "git" || !spec.repo) return Result.ok({ resourceId, deploymentId: null });
  const gitRepoId = await requireManifestRepo(name, spec.repo, organizationId);
  if (gitRepoId.isErr()) return Result.err(gitRepoId.error);
  const updated = await updateService(
    {
      projectId,
      organizationId,
      resourceId,
      gitRepoId: gitRepoId.value,
      branch: spec.branch ?? null,
    },
    log,
    "none",
  );
  return updated
    .map(() => ({ resourceId, deploymentId: null }))
    .mapError(
      (error) =>
        new ManifestApplySkipError({
          resource: "service",
          name,
          reason: `source change failed: ${error.message}`,
        }),
    );
}
