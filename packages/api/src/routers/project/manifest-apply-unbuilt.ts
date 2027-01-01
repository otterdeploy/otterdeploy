/**
 * Git services an apply finds created but never built. Split from
 * ./manifest-apply-phases-services.ts for size.
 */
import type { ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment, serviceResource } from "@otterdeploy/db/schema/project";
import { and, eq, isNotNull, like, notExists } from "drizzle-orm";

import type { ApplyContext, GitBuild } from "./manifest-apply-phases";

import { lookupServiceId } from "./manifest-apply-support";

/**
 * A git service whose first build never started: bound to a repo, still on
 * its placeholder image, and no deployment of any kind ever recorded.
 *
 * Read fresh: the apply that created it may have finished a moment ago.
 */
async function neverBuilt(resourceId: ResourceId): Promise<boolean> {
  const [row] = await db
    .select({ id: serviceResource.resourceId })
    .from(serviceResource)
    .where(
      and(
        eq(serviceResource.resourceId, resourceId),
        like(serviceResource.image, "pending:%"),
        isNotNull(serviceResource.gitRepoId),
        notExists(
          db
            .select({ id: deployment.id })
            .from(deployment)
            .where(eq(deployment.resourceId, resourceId)),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Git services this apply has no change for that were created and never
 * built, so the apply builds them.
 *
 * The create promised a build. If the apply that created one was cut short
 * before its build was enqueued (a crash, a restart), the service exists,
 * matches the manifest, and diffs as a no-op on every later apply: nothing
 * would ever build it again short of a manual Deploy. A service whose build
 * did start and failed has a deployment, and is left to the operator.
 */
export async function unbuiltGitServices(
  ctx: ApplyContext,
  noOpServiceNames: readonly string[],
): Promise<GitBuild[]> {
  const found = await Promise.all(
    noOpServiceNames.map(async (name): Promise<GitBuild | null> => {
      if (ctx.manifest.services[name]?.source !== "git") return null;
      const resourceId = await lookupServiceId(ctx.projectId, name, ctx.scope);
      if (!resourceId || !(await neverBuilt(resourceId))) return null;
      return { resourceId, name };
    }),
  );
  return found.filter((b): b is GitBuild => b !== null);
}
