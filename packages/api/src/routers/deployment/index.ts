/**
 * Deployment router: cross-resource deployment reads. Per-resource
 * deployment history lives under `project.resource.deployments.*`
 * (see ../project/router-resource-deployments); this namespace holds the
 * project-wide views.
 */
import { matchError } from "better-result";

import { orgScopedProcedure, requirePermission } from "../../index";
import { getDeployActivity } from "./activity";
import { cancelDeployment } from "./cancel";
import { listProjectDeployments } from "./list-by-project";
import { confirmRecovery } from "./release-recovery";

export const deploymentRouter = {
  activity: orgScopedProcedure.deployment.activity.handler(async ({ input, context }) =>
    getDeployActivity({
      organizationId: context.activeOrganizationId,
      limit: input.limit,
    }),
  ),

  // Stopping a deploy is a deploy action: the same permission as restart and
  // rollback, not just membership.
  cancel: requirePermission({ service: ["deploy"] }).deployment.cancel.handler(
    async ({ input, context, errors }) => {
      context.log.set({ target: { type: "deployment", id: input.deploymentId } });
      const result = await cancelDeployment({
        deploymentId: input.deploymentId,
        organizationId: context.activeOrganizationId,
        // Recorded on the row so history says who stopped it, not just that it
        // stopped.
        cancelledBy: context.session?.user.email ?? context.session?.user.id ?? "an operator",
      });
      if (result.isErr()) {
        throw matchError(result.error, {
          DeploymentNotFoundError: () => errors.NOT_FOUND(),
          DeploymentNotCancellableError: () => errors.CONFLICT(),
        });
      }
      return result.value;
    },
  ),

  confirmRecovery: requirePermission({ service: ["deploy"] }).deployment.confirmRecovery.handler(
    async ({ input, context, errors }) => {
      context.log.set({
        target: { type: "deployment", id: input.deploymentId, projectId: input.projectId },
      });
      const result = await confirmRecovery({
        ...input,
        organizationId: context.activeOrganizationId,
        actor: context.session?.user.email ?? context.session?.user.id ?? "an API key",
      });
      if (result.isErr()) {
        throw matchError(result.error, {
          ReleaseNotFoundError: () => errors.NOT_FOUND(),
          ReleaseRecoveryError: (error) => errors.CONFLICT({ message: error.message }),
        });
      }
      return result.value;
    },
  ),

  listByProject: orgScopedProcedure.deployment.listByProject.handler(
    async ({ input, context, errors }) => {
      context.log.set({ target: { type: "project", id: input.projectId } });
      const result = await listProjectDeployments({
        projectId: input.projectId,
        organizationId: context.activeOrganizationId,
        resourceId: input.resourceId,
        status: input.status,
        environment: input.environmentId
          ? { environmentId: input.environmentId, isMain: input.environmentIsMain }
          : undefined,
        q: input.q,
        people:
          input.people?.length || input.automatic
            ? { names: input.people ?? [], automatic: input.automatic ?? false }
            : undefined,
        since: input.since ? new Date(input.since) : undefined,
        limit: input.limit,
        offset: input.offset,
      });
      if (result.isErr()) {
        throw matchError(result.error, {
          ProjectNotFoundError: () => errors.NOT_FOUND(),
        });
      }
      return result.value;
    },
  ),
};
