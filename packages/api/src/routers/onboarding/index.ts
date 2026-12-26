import { matchError } from "better-result";

import { orgScopedProcedure, requirePermission } from "../../index";
import { launchOnboarding } from "./launch";
import { markLaunched, readProgress, writeProgress } from "./queries";

export const onboardingRouter = {
  get: orgScopedProcedure.onboarding.get.handler(async ({ context }) => {
    const progress = await readProgress(context.activeOrganizationId);
    return {
      page: progress.page,
      state: progress.state,
      launchedAt: progress.launchedAt,
      projectSlug: progress.projectSlug,
    };
  }),

  save: requirePermission({ project: ["create"] }).onboarding.save.handler(
    async ({ input, context, errors }) => {
      const saved = await writeProgress(context.activeOrganizationId, input);
      if (saved === "launched") throw errors.CONFLICT();
      return { ok: true as const };
    },
  ),

  finish: requirePermission({ project: ["create"] }).onboarding.finish.handler(
    async ({ context }) => {
      const progress = await readProgress(context.activeOrganizationId);
      if (!progress.launchedAt) await markLaunched(context.activeOrganizationId, null);
      return { ok: true as const };
    },
  ),

  launch: requirePermission({ project: ["create"] }).onboarding.launch.handler(
    async ({ input, context, errors }) => {
      context.log.set({ target: { type: "organization", id: context.activeOrganizationId } });
      const launched = await launchOnboarding({
        organizationId: context.activeOrganizationId,
        plan: input,
        actorUserId: context.session?.user.id ?? null,
      });
      if (launched.isErr()) {
        throw matchError(launched.error, {
          LaunchPlanInvalidError: (error) => errors.INVALID_PLAN({ message: error.message }),
          LaunchRepoNotFoundError: (error) =>
            errors.REPO_NOT_FOUND({ message: error.message, data: { repo: error.repo } }),
          LaunchSlugConflictError: (error) => errors.CONFLICT({ message: error.message }),
          LaunchApplyFailedError: (error) => errors.APPLY_FAILED({ message: error.message }),
        });
      }
      return launched.value;
    },
  ),
};
