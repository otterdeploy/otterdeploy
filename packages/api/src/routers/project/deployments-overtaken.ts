import type { DeploymentId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment } from "@otterdeploy/db/schema/project";
import { and, eq, inArray } from "drizzle-orm";

import { publishResourceChanged } from "./project-event-bus";

/**
 * A newer change took over before this deployment was ready. It did not fail,
 * so nobody is notified, and it never ran, so it is no version to roll back to.
 * Only from pending/building, like every terminal write on the row.
 */
export async function markDeploymentOvertaken(deploymentId: DeploymentId): Promise<void> {
  const [row] = await db
    .update(deployment)
    .set({
      status: "cancelled",
      errorMessage: "A newer change took over before this version was ready",
      completedAt: new Date(),
    })
    .where(
      and(eq(deployment.id, deploymentId), inArray(deployment.status, ["pending", "building"])),
    )
    .returning({ resourceId: deployment.resourceId });
  if (row) void publishResourceChanged(row.resourceId);
}
