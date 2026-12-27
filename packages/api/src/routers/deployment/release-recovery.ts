/**
 * Confirming that a failed or cut-off hook has been dealt with, which lets the
 * service deploy again. It records a person's judgement; it changes nothing in
 * the database the hook touched, and does not run anything.
 */
import type { DeploymentId, OrganizationId, ProjectId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment, deploymentRelease, project, resource } from "@otterdeploy/db/schema/project";
import { withTimeout } from "@otterdeploy/shared/promise";
import { Result, TaggedError } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";

import { docker } from "../docker/client";
import { publishResourceChanged } from "../project/project-event-bus";

class ReleaseNotFoundError extends TaggedError("ReleaseNotFoundError")<{
  message: string;
}>() {}
class ReleaseRecoveryError extends TaggedError("ReleaseRecoveryError")<{
  message: string;
}>() {}

interface HookContainer {
  Id: string;
  State: string;
  Labels: Record<string, string>;
}
/** What this needs of Docker: `docker.containers`, or a test's stand-in. */
export interface Containers {
  list(options: { all: boolean }): Promise<Result<HookContainer[], unknown>>;
  getContainer(id: string): { remove(): Promise<unknown> };
}

interface ConfirmInput {
  projectId: ProjectId;
  deploymentId: DeploymentId;
  organizationId: OrganizationId;
  note: string;
  actor: string;
}

const conflict = (message: string) => Result.err(new ReleaseRecoveryError({ message }));

/** This deployment's hook containers. Failed ones are kept so they can be read. */
async function hookContainers(containers: Containers, id: DeploymentId) {
  const listed = await Result.tryPromise({
    try: () => withTimeout(containers.list({ all: true }), 5_000, "list hook containers"),
    catch: () => null,
  });
  if (listed.isErr() || listed.value.isErr()) return null;
  return listed.value.value.filter(
    (c) => c.Labels["otterdeploy.deployment.id"] === id && Boolean(c.Labels["otterdeploy.hook"]),
  );
}

export async function confirmRecovery(
  input: ConfirmInput,
  containers: Containers = docker.containers,
): Promise<Result<{ id: DeploymentId }, ReleaseNotFoundError | ReleaseRecoveryError>> {
  const [found] = await db
    .select({
      resourceId: resource.id,
      state: deploymentRelease.state,
      acknowledgedAt: deploymentRelease.acknowledgedAt,
    })
    .from(deploymentRelease)
    .innerJoin(deployment, eq(deployment.id, deploymentRelease.deploymentId))
    .innerJoin(resource, eq(resource.id, deployment.resourceId))
    .innerJoin(project, eq(project.id, resource.projectId))
    .where(
      and(
        eq(deployment.id, input.deploymentId),
        eq(project.id, input.projectId),
        eq(project.organizationId, input.organizationId),
      ),
    );
  if (!found) return Result.err(new ReleaseNotFoundError({ message: "Release not found" }));
  if (found.state !== "requires-attention" || found.acknowledgedAt !== null) {
    return conflict("This release does not need attention.");
  }

  const hooks = await hookContainers(containers, input.deploymentId);
  if (hooks === null) {
    return conflict("Docker did not answer, so a hook may still be running. Try again.");
  }
  if (hooks.some((c) => c.State !== "exited" && c.State !== "dead")) {
    return conflict(
      "A hook container is still running. Stop it, or let it finish, then try again.",
    );
  }

  const [confirmed] = await db
    .update(deploymentRelease)
    .set({ acknowledgedAt: sql`now()`, acknowledgedBy: input.actor, recoveryNote: input.note })
    .where(
      and(
        eq(deploymentRelease.deploymentId, input.deploymentId),
        isNull(deploymentRelease.acknowledgedAt),
      ),
    )
    .returning({ id: deploymentRelease.deploymentId });
  if (!confirmed) return conflict("Somebody else just confirmed this.");
  void publishResourceChanged(found.resourceId);
  // They were kept for this moment. Best effort: a leftover costs only disk.
  for (const hook of hooks) {
    await Result.tryPromise({
      try: () => containers.getContainer(hook.Id).remove(),
      catch: () => null,
    });
  }
  return Result.ok(confirmed);
}
