import type { ProjectId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import {
  environment,
  meshNetwork,
  netbirdBinding as binding,
  project,
  resource,
  serviceResource,
} from "@otterdeploy/db/schema";
import { publicRoutesSchema } from "@otterdeploy/shared/netbird-routes";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import type { ProxyRouteInput } from "./types";

import { environmentScope, runtimeServiceName } from "../lib/environment/scoping";
import { acmeForPlatformHost } from "../routers/service/domain-rules";
import { routeValidationError } from "./route-validation";

// Never create a normal proxy_route for a private endpoint. It could be
// re-enabled, edited, or rendered as a catch-all by an older controller.
// Derive the restricted site only from the latest confirmed private target.
export async function listNetbirdPublicRoutes(projectId?: ProjectId) {
  const rows = await db
    .select({
      projectId: binding.projectId,
      domain: binding.domain,
      suffix: binding.suffix,
      publicRoutes: binding.publicRoutes,
      host: binding.host,
      port: binding.port,
      placementServerId: resource.placementServerId,
      serviceName: serviceResource.serviceName,
      main: project.environmentId,
      environmentId: environment.id,
      slug: environment.slug,
    })
    .from(binding)
    .innerJoin(
      project,
      and(eq(project.id, binding.projectId), eq(project.organizationId, binding.organizationId)),
    )
    .innerJoin(
      meshNetwork,
      and(
        eq(meshNetwork.organizationId, binding.organizationId),
        eq(meshNetwork.provider, "netbird"),
        eq(meshNetwork.status, "connected"),
        eq(meshNetwork.accountId, binding.accountId),
        eq(meshNetwork.managementUrl, binding.managementUrl),
      ),
    )
    .innerJoin(
      resource,
      and(eq(resource.id, binding.resourceId), eq(resource.projectId, project.id)),
    )
    .innerJoin(serviceResource, eq(serviceResource.resourceId, resource.id))
    .innerJoin(
      environment,
      and(
        eq(environment.projectId, project.id),
        eq(environment.id, sql`coalesce(${resource.environmentId}, ${project.environmentId})`),
        eq(environment.id, sql`coalesce(${binding.environmentId}, ${project.environmentId})`),
      ),
    )
    .where(
      and(
        projectId ? eq(project.id, projectId) : undefined,
        eq(binding.enabled, true),
        eq(binding.status, "active"),
        eq(binding.observedRevision, binding.revision),
        isNotNull(binding.domainVerifiedAt),
        isNotNull(binding.remoteId),
        isNull(resource.previewId),
        eq(environment.protected, false),
        eq(serviceResource.publicEnabled, false),
        sql`${binding.publicRoutes} <> '[]'::jsonb`,
      ),
    )
    .orderBy(asc(binding.domain));
  const routes: (ProxyRouteInput & { projectId: ProjectId })[] = [];
  for (const row of rows) {
    const rules = publicRoutesSchema.safeParse(row.publicRoutes);
    const scope = environmentScope({ slug: row.slug, isMain: row.main === row.environmentId });
    if (
      !rules.success ||
      !rules.data.length ||
      !row.port ||
      row.host !== runtimeServiceName(row.serviceName, scope) ||
      row.domain.slice(row.domain.indexOf(".") + 1) !== row.suffix
    )
      continue;
    const route = {
      projectId: row.projectId,
      domain: row.domain,
      type: "http",
      protocol: "http",
      layer4Alpn: null,
      upstreamHost: row.host,
      upstreamPort: row.port,
      publicRoutes: rules.data,
      placementServerId: row.placementServerId,
      usesAcme: acmeForPlatformHost({
        domain: row.domain,
        apexVerified: true,
        isLocalBase: false,
        dnsState: "unknown",
      }),
    } satisfies ProxyRouteInput;
    if (!routeValidationError(route)) routes.push(route);
  }
  return routes;
}
