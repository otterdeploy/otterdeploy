import { proxyRoute } from "@otterdeploy/db/schema/proxy-route";
import { and, eq, inArray } from "drizzle-orm";

// The public edge, its per-node placements and certificate jobs must agree.
export function publicScope() {
  return inArray(proxyRoute.exposureScope, ["public", "both"]);
}
export function publicRouteFilter() {
  return and(publicScope(), eq(proxyRoute.enabled, true), eq(proxyRoute.disabledByUser, false));
}
