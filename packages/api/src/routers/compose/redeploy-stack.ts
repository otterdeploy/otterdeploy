/**
 * `compose.redeploy` for a stack of prebuilt images: answer, then roll.
 *
 * The roll can take as long as its slowest healthcheck allows, and a request
 * ends after 120 seconds. The one that waited for it answered with a timeout,
 * the client sent it again, and every repeat rolled the stack once more.
 */
import type { ProjectId, ResourceId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { Result } from "better-result";
import { log as globalLog } from "evlog";

import { planStackDeploy } from "./deploy";
import {
  type ComposeDeployError,
  isAlreadyRolling,
  openStackDeployment,
  rollOutStack,
} from "./deploy-run";

/** Checks the stack and starts its rollout. Ok once the deployment row exists;
 *  the outcome lands on that row. A stack that is rolling out exactly this
 *  already is left to it. */
export async function startStackRedeploy(
  input: { projectId: ProjectId; resourceId: ResourceId },
  log: RequestLogger,
): Promise<Result<void, ComposeDeployError>> {
  const plan = await planStackDeploy(input, log);
  if (plan.isErr()) return Result.err(plan.error);
  if (isAlreadyRolling(plan.value)) {
    log.set({ stackRedeploy: { alreadyRolling: true } });
    return Result.ok();
  }
  const deploymentId = await openStackDeployment(plan.value, "redeploy");
  // Not awaited, and never rejects: whatever goes wrong is on the row by then.
  void Result.tryPromise(() =>
    rollOutStack(plan.value, { deploymentId, ownsDeployment: true, reason: "redeploy" }),
  ).then((rolled) => {
    if (rolled.isErr()) {
      globalLog.error({ stackRedeploy: { deploymentId, error: rolled.error.message } });
    }
  });
  return Result.ok();
}
