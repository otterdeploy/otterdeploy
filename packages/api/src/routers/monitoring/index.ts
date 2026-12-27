/**
 * Monitoring router. Three permission tiers, from packages/auth/src/permissions.ts:
 *
 *   monitoring:read    every list/get, including a status page's draft, its
 *                      components and its domains;
 *   monitoring:update  every write to checks, pages, components, domains,
 *                      incidents and maintenance windows;
 *   statusPage:publish / statusPage:subscribers
 *                      the two actions with an audience outside the org:
 *                      admin/owner only, and never an API key.
 *
 * Every record is scoped by `context.activeOrganizationId`:
 *   - a record addressed by id that is another organization's reads as
 *     NOT_FOUND (no way to learn that it exists);
 *   - a record named inside a request body (a check on a component, a
 *     component on an incident or window) that is not this organization's is
 *     FORBIDDEN: the organization is right, the reference is the mismatch;
 *   - a stale `version` is CONFLICT, and nothing else is.
 * Every record delete names the version it read, like an update. Every write
 * publishes a `monitoring` resync on the org event stream so other sessions
 * refetch their collections.
 */
import { checksRouter } from "./router-checks";
import { incidentsRouter } from "./router-incidents";
import { maintenanceRouter } from "./router-maintenance";
import { statusPagesRouter } from "./router-pages";

export const monitoringRouter = {
  checks: checksRouter,
  statusPages: statusPagesRouter,
  incidents: incidentsRouter,
  maintenance: maintenanceRouter,
};
