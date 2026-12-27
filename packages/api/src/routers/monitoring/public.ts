/**
 * The public status page: what an anonymous reader at
 * `/api/public/status/<org>/<slug>` receives.
 *
 * Served by a plain HTTP route in apps/server rather than a procedure: every
 * procedure in this package is authenticated by construction (see the
 * structural test od-5j8.2), and this is the one monitoring surface that must
 * not be.
 *
 * Two gates, both in the query: the page must be `public` AND `published_at`
 * must be set. A draft, a private page, an unknown slug and an unknown
 * organization are all the same `null`, so the response cannot be used to
 * enumerate pages.
 *
 * The projection is an allowlist (MONITORING.md §7.3) and is parsed through
 * `publicStatusPageSchema` on the way out: a field the schema does not name
 * is a failure here, not a leak there. Check targets, hostnames, subscriber
 * addresses, postmortems and internal ids never enter it.
 */
import type { StatusPageComponentId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { organization } from "@otterdeploy/db/schema/auth";
import {
  healthCheck,
  healthCheckState,
  incident,
  incidentComponent,
  incidentUpdate,
  maintenanceComponent,
  maintenanceWindow,
  statusPage,
  statusPageComponent,
} from "@otterdeploy/db/schema/monitoring";
import {
  PUBLIC_PAST_MAINTENANCE_WINDOW_MS,
  PUBLIC_RESOLVED_INCIDENT_WINDOW_MS,
  PUBLIC_UPTIME_DAYS,
  type PublicStatusPage,
  publicStatusPageSchema,
} from "@otterdeploy/shared/monitoring-public";
import { Temporal } from "@otterdeploy/shared/temporal";
import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";

import { readUptime } from "../../check-runner/history";
import { toIso, toIsoOrNull } from "./queries-shared";

/** Resolve `<org>/<slug>` to a page that may be served, or null. */
async function findServablePage(organizationSlug: string, pageSlug: string) {
  const [row] = await db
    .select({ page: statusPage })
    .from(statusPage)
    .innerJoin(organization, eq(organization.id, statusPage.organizationId))
    .where(
      and(
        eq(organization.slug, organizationSlug),
        eq(statusPage.slug, pageSlug),
        eq(statusPage.visibility, "public"),
        isNotNull(statusPage.publishedAt),
      ),
    );
  return row?.page ?? null;
}

export async function readPublicStatusPage(
  organizationSlug: string,
  pageSlug: string,
  now: Temporal.Instant = Temporal.Now.instant(),
): Promise<PublicStatusPage | null> {
  const page = await findServablePage(organizationSlug, pageSlug);
  if (!page?.publishedAt) return null;

  const components = await db
    .select({
      id: statusPageComponent.id,
      name: statusPageComponent.name,
      checkId: healthCheck.id,
      enabled: healthCheck.enabled,
      state: healthCheckState.state,
    })
    .from(statusPageComponent)
    .leftJoin(healthCheck, eq(healthCheck.id, statusPageComponent.checkId))
    .leftJoin(healthCheckState, eq(healthCheckState.checkId, healthCheck.id))
    .where(eq(statusPageComponent.statusPageId, page.id))
    .orderBy(
      asc(statusPageComponent.position),
      asc(statusPageComponent.createdAt),
      asc(statusPageComponent.id),
    );
  const componentIds = components.map((c) => c.id);

  const checkIds = components.flatMap((c) => (c.checkId === null ? [] : [c.checkId]));

  const [incidents, maintenance, uptime] = await Promise.all([
    publicIncidents(componentIds, now),
    publicMaintenance(componentIds, now),
    readUptime(checkIds, PUBLIC_UPTIME_DAYS, now.epochMilliseconds),
  ]);

  return publicStatusPageSchema.parse({
    name: page.name,
    description: page.description,
    accent: page.accent,
    components: components.map((c) => ({
      id: c.id,
      name: c.name,
      live:
        c.checkId === null
          ? null
          : {
              // A paused check knows nothing about now.
              state: c.enabled ? (c.state ?? "unknown") : "unknown",
              uptime: uptime.get(c.checkId) ?? { percent: null, days: [] },
            },
    })),
    incidents,
    maintenance,
    publishedAt: toIso(page.publishedAt),
  });
}

/** Open incidents on this page's components, plus those resolved recently. */
async function publicIncidents(componentIds: StatusPageComponentId[], now: Temporal.Instant) {
  if (componentIds.length === 0) return [];
  const links = await db
    .select({
      incidentId: incidentComponent.incidentId,
      componentId: incidentComponent.componentId,
    })
    .from(incidentComponent)
    .where(inArray(incidentComponent.componentId, componentIds));
  const incidentIds = [...new Set(links.map((l) => l.incidentId))];
  if (incidentIds.length === 0) return [];

  const cutoff = now.subtract({ milliseconds: PUBLIC_RESOLVED_INCIDENT_WINDOW_MS });
  const rows = await db
    .select({
      id: incident.id,
      title: incident.title,
      status: incident.status,
      startedAt: incident.startedAt,
      resolvedAt: incident.resolvedAt,
    })
    .from(incident)
    .where(inArray(incident.id, incidentIds))
    .orderBy(desc(incident.startedAt), desc(incident.id));
  const shown = rows.filter(
    (r) =>
      r.resolvedAt === null ||
      Temporal.Instant.compare(Temporal.Instant.from(toIso(r.resolvedAt)), cutoff) >= 0,
  );
  if (shown.length === 0) return [];

  const updates = await db
    .select({
      id: incidentUpdate.id,
      incidentId: incidentUpdate.incidentId,
      status: incidentUpdate.status,
      message: incidentUpdate.message,
      createdAt: incidentUpdate.createdAt,
    })
    .from(incidentUpdate)
    .where(
      inArray(
        incidentUpdate.incidentId,
        shown.map((r) => r.id),
      ),
    )
    .orderBy(asc(incidentUpdate.createdAt), asc(incidentUpdate.id));

  // Only this page's components: an incident that also touches a component on
  // another page does not reveal that other page's component ids.
  const own = new Set(componentIds);
  return shown.map((r) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    startedAt: toIso(r.startedAt),
    resolvedAt: toIsoOrNull(r.resolvedAt),
    componentIds: links
      .filter((l) => l.incidentId === r.id && own.has(l.componentId))
      .map((l) => l.componentId),
    updates: updates
      .filter((u) => u.incidentId === r.id)
      .map((u) => ({ id: u.id, status: u.status, message: u.message, at: toIso(u.createdAt) })),
  }));
}

/** Windows on this page's components that are upcoming, running, or just ended. */
async function publicMaintenance(componentIds: StatusPageComponentId[], now: Temporal.Instant) {
  if (componentIds.length === 0) return [];
  const links = await db
    .select({
      windowId: maintenanceComponent.maintenanceWindowId,
      componentId: maintenanceComponent.componentId,
    })
    .from(maintenanceComponent)
    .where(inArray(maintenanceComponent.componentId, componentIds));
  const windowIds = [...new Set(links.map((l) => l.windowId))];
  if (windowIds.length === 0) return [];

  const cutoff = now.subtract({ milliseconds: PUBLIC_PAST_MAINTENANCE_WINDOW_MS });
  const rows = await db
    .select({
      id: maintenanceWindow.id,
      title: maintenanceWindow.title,
      message: maintenanceWindow.message,
      startsAt: maintenanceWindow.startsAt,
      endsAt: maintenanceWindow.endsAt,
    })
    .from(maintenanceWindow)
    .where(inArray(maintenanceWindow.id, windowIds))
    .orderBy(desc(maintenanceWindow.startsAt), desc(maintenanceWindow.id));
  const own = new Set(componentIds);
  return rows
    .filter((r) => Temporal.Instant.compare(Temporal.Instant.from(toIso(r.endsAt)), cutoff) >= 0)
    .map((r) => ({
      id: r.id,
      title: r.title,
      message: r.message,
      startsAt: toIso(r.startsAt),
      endsAt: toIso(r.endsAt),
      componentIds: links
        .filter((l) => l.windowId === r.id && own.has(l.componentId))
        .map((l) => l.componentId),
    }));
}
