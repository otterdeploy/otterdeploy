/**
 * What an installation administrator has allowed one stack: the Docker socket,
 * and Linux capabilities beyond those every container has. Read from the
 * stack's row, never from its file, which a member controls.
 */
import type { ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { composeResource } from "@otterdeploy/db/schema/project";
import { eq, sql } from "drizzle-orm";

import type { StackGrants } from "../../stack/compose/grants";
import type { ComposeRecord } from "./queries";

/** What installation administrators have allowed this stack. Only
 *  `setDockerSocketGrant` and `setCapabilityGrant` below write these columns. */
export function stackGrants(
  compose: Pick<ComposeRecord["compose"], "dockerSocketGrantedAt" | "grantedCapabilities">,
): StackGrants {
  return {
    dockerSocket: compose.dockerSocketGrantedAt !== null,
    capabilities: compose.grantedCapabilities,
  };
}

/** What a stack may have until an installation administrator says otherwise. */
const NO_GRANTS: StackGrants = { dockerSocket: false, capabilities: [] };

/** The grants of the stack a service belongs to; none for a standalone
 *  service or a stack that is gone (`stack_id` is SET NULL on delete). */
export async function loadStackGrants(stackId: ResourceId | null): Promise<StackGrants> {
  if (!stackId) return NO_GRANTS;
  const [row] = await db
    .select({
      dockerSocketGrantedAt: composeResource.dockerSocketGrantedAt,
      grantedCapabilities: composeResource.grantedCapabilities,
    })
    .from(composeResource)
    .where(eq(composeResource.resourceId, stackId))
    .limit(1);
  return row ? stackGrants(row) : NO_GRANTS;
}

/** Record (or clear) an installation administrator's Docker socket grant on
 *  one stack. The caller is the install-admin gated, audited procedure; no
 *  other path writes these columns. */
export async function setDockerSocketGrant(input: {
  resourceId: ResourceId;
  granted: boolean;
  /** The granting install admin; null only if the session carried no user. */
  userId: string | null;
}): Promise<void> {
  await db
    .update(composeResource)
    .set(
      input.granted
        ? { dockerSocketGrantedAt: sql`now()`, dockerSocketGrantedBy: input.userId }
        : { dockerSocketGrantedAt: null, dockerSocketGrantedBy: null },
    )
    .where(eq(composeResource.resourceId, input.resourceId));
}

/** Record which capabilities beyond Docker's own set an installation
 *  administrator allows one stack. As above: only the gated procedure calls it. */
export async function setCapabilityGrant(input: {
  resourceId: ResourceId;
  capabilities: string[];
  userId: string | null;
}): Promise<void> {
  await db
    .update(composeResource)
    .set({ grantedCapabilities: input.capabilities, capabilitiesGrantedBy: input.userId })
    .where(eq(composeResource.resourceId, input.resourceId));
}
