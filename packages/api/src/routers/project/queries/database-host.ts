import type { DatabaseEngine } from "@otterdeploy/shared/database-engines";
import type { ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { databaseResource, project, resource } from "@otterdeploy/db/schema/project";
import { eq } from "drizzle-orm";

/**
 * Minimal host lookup for the runtime path: the coordinates needed to inspect
 * the server's container. Not org-scoped on purpose — the caller already holds
 * an org-scoped record, and the host id on it was written by a create that WAS
 * scoped, so a second check here would only turn a legitimate cross-project
 * host into a phantom "missing" runtime.
 */
export async function getHostForRuntime(hostResourceId: ResourceId): Promise<{
  name: string;
  engine: DatabaseEngine;
  projectSlug: string;
  serviceName: string | null;
  volumeName: string | null;
} | null> {
  const [row] = await db
    .select({
      name: resource.name,
      engine: databaseResource.engine,
      projectSlug: project.slug,
      // The HOST's recorded names: a tenant has none of its own and is
      // inspected under these (od-jwx).
      serviceName: databaseResource.serviceName,
      volumeName: databaseResource.volumeName,
    })
    .from(databaseResource)
    .innerJoin(resource, eq(resource.id, databaseResource.resourceId))
    .innerJoin(project, eq(project.id, resource.projectId))
    .where(eq(databaseResource.resourceId, hostResourceId))
    .limit(1);
  return row ?? null;
}
