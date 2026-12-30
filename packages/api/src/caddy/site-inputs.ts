import type { ProjectId } from "@otterdeploy/shared/id";

import { createHash } from "node:crypto";

import type { ProxyRouteRecord } from "./queries";
import type { ProxyRouteInput } from "./types";

import { listNetbirdPublicRoutes } from "./netbird-routes";
import { toRouteInput } from "./route-input";
import { protectionFloorRouteIds } from "./service-protection";
import { withServiceVips } from "./service-vips";

// The live edge, its desired revision and the project viewer must agree.
// Only ordinary routes may use otterd VIPs. NetBird checked a Swarm target.
export async function loadSiteInputs(records: ProxyRouteRecord[], projectId?: ProjectId) {
  const [protectedIds, restricted] = await Promise.all([
    protectionFloorRouteIds(),
    listNetbirdPublicRoutes(projectId),
  ]);
  const ordinary = records.filter(
    (r) => r.enabled && !r.disabledByUser && r.exposureScope !== "private",
  );
  const routes = await withServiceVips(ordinary.map((r) => toRouteInput(r, protectedIds)));
  const projectIds = [...new Set([...ordinary, ...restricted].map((r) => r.projectId))];
  return { routes: [...routes, ...restricted], projectIds };
}

export type SiteInputs = Awaited<ReturnType<typeof loadSiteInputs>>;

// Moving a service changes which worker edge should remove the old rules
// even when its DNS name and the main Caddyfile stay byte-identical.
export function siteRevision(caddyfile: string, routes: ProxyRouteInput[]) {
  const hash = createHash("sha256").update(caddyfile);
  for (const route of routes) {
    if (route.publicRoutes) hash.update(JSON.stringify([route.domain, route.placementServerId]));
  }
  return hash.digest("hex").slice(0, 12);
}
