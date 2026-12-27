import type { DeploymentId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment } from "@otterdeploy/db/schema";
import { eq } from "drizzle-orm";

/** A deployment's lifecycle status right now, or null when the row is gone. */
export async function currentDeploymentStatus(
  deploymentId: DeploymentId,
): Promise<(typeof deployment.$inferSelect)["status"] | null> {
  const [row] = await db
    .select({ status: deployment.status })
    .from(deployment)
    .where(eq(deployment.id, deploymentId))
    .limit(1);
  return row?.status ?? null;
}
