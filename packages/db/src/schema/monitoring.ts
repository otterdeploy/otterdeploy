import type {
  HealthCheckId,
  IncidentId,
  IncidentUpdateId,
  MaintenanceWindowId,
  OrganizationId,
  ProbeObservationId,
  StatusPageComponentId,
  StatusPageDomainId,
  StatusPageId,
  StatusPageSubscriberId,
} from "@otterdeploy/shared/id";

/**
 * Monitoring control plane: what the organization CONFIGURES, plus the current
 * state of each check. Results over time live in ./health-data.ts.
 *
 *   health_check: one outside-in check (MONITORING.md §3). `version` climbs on
 *     every edit; the runtime pins a result to the check version that produced
 *     it, which is what "versioned health_check" in §6 means.
 *
 *   status_page: one public surface, addressed as /status/<org>/<slug>.
 *     `published_at` is the publish switch: null is a draft nobody outside the
 *     organization can read. `visibility` is a second gate on top: a private
 *     page is never served publicly even when published.
 *   status_page_component: a named row on a page, optionally bound to a check
 *     whose state it then shows. `position` is the display order.
 *   status_page_domain: a custom hostname. Unique across the whole install
 *     (§7.3), so two organizations cannot both claim status.example.com.
 *     `verified_at` stays null until the serving monitor proves ownership.
 *   status_page_subscriber: an email address on a page. `confirmed_at` is the
 *     double opt-in (§7.3) and stays null until delivery exists.
 *
 *   incident / incident_update: an incident is a header; the story is the
 *     append-only update timeline, one row per update with its own id so a
 *     delivery ledger can name exactly which update it sent. `status` on the
 *     incident mirrors the latest update's status. `postmortem` is internal
 *     and never leaves the control plane. `opened_by_observation_id` is where
 *     an automatic incident records the probe observation that opened it.
 *   incident_component / maintenance_component: which page components an
 *     incident or window affects. Plain join tables; a public page shows the
 *     incidents that touch its own components and nothing from other pages.
 *
 *   maintenance_window: a scheduled notice with a start and an end.
 *
 * Every mutable record carries `version` for per-record optimistic
 * concurrency: an update names the version it read and fails with a conflict
 * when another writer got there first. Timestamps are `timestamptz`; the API
 * converts them to ISO strings the moment they leave the driver (CLAUDE.md:
 * time is Temporal).
 */
import { ID_PREFIX, createId } from "@otterdeploy/shared/id";
import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { organization } from "./auth";

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const healthCheckProtocolEnum = pgEnum("health_check_protocol", [
  "http",
  "tcp",
  "dns",
  "tls",
]);

/** What the latest rounds of a check add up to (shared CHECK_STATES). */
export const healthCheckStateEnum = pgEnum("health_check_status", [
  "up",
  "degraded",
  "down",
  "unknown",
]);

export const statusPageVisibilityEnum = pgEnum("status_page_visibility", ["public", "private"]);

export const incidentStatusEnum = pgEnum("incident_status", [
  "investigating",
  "identified",
  "monitoring",
  "resolved",
]);

/** `timestamptz`. Drizzle hands these over as `Date`: the one library seam the
 *  repo's Temporal rule allows, converted to an ISO string at the query
 *  boundary (routers/monitoring/queries-shared.ts) and never touched after. */
const instant = (name: string) => timestamp(name, { withTimezone: true });

const stamps = {
  createdAt: instant("created_at").defaultNow().notNull(),
  updatedAt: instant("updated_at").defaultNow().notNull(),
};

/** The owning organization; every row is scoped by it. */
const organizationRef = () =>
  text("organization_id")
    .notNull()
    .$type<OrganizationId>()
    .references(() => organization.id, { onDelete: "cascade" });

/** Optimistic-concurrency counter: starts at 1, +1 per successful update. */
const version = integer("version").notNull().default(1);

// ---------------------------------------------------------------------------
// health_check
// ---------------------------------------------------------------------------

export const healthCheck = pgTable(
  "health_check",
  {
    id: text("id")
      .primaryKey()
      .$type<HealthCheckId>()
      .$defaultFn(() => createId(ID_PREFIX.healthCheck)),
    organizationId: organizationRef(),
    name: text("name").notNull(),
    protocol: healthCheckProtocolEnum("protocol").notNull(),
    /** URL for http; host[:port] for the others. Never shown on a public page. */
    target: text("target").notNull(),
    intervalSeconds: integer("interval_seconds").notNull(),
    timeoutMs: integer("timeout_ms").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    version,
    ...stamps,
  },
  (t) => [index("health_check_org_idx").on(t.organizationId)],
);

export type HealthCheckRow = typeof healthCheck.$inferSelect;

/**
 * One row per check that has been scheduled at least once: when it is due and
 * what its latest round said. Written only by the check runner
 * (packages/api/src/check-runner). History is not here: every round also goes
 * into the health data ledger (./health-data.ts), which uptime is read from.
 */
export const healthCheckState = pgTable(
  "health_check_state",
  {
    checkId: text("check_id")
      .primaryKey()
      .$type<HealthCheckId>()
      .references(() => healthCheck.id, { onDelete: "cascade" }),
    /** Claiming a round moves this one interval ahead, so a round is run once
     *  however many processes are looking. */
    nextRunAt: instant("next_run_at").notNull(),
    state: healthCheckStateEnum("state").notNull().default("unknown"),
    /** When `state` last changed. */
    since: instant("since").defaultNow().notNull(),
    checkedAt: instant("checked_at"),
    latencyMs: integer("latency_ms"),
    /** Why it is not up. Never leaves the organization. */
    message: text("message"),
    /** The state subscribers were last told about. Lags `state` through a
     *  maintenance window, so a failure that outlives it is still announced. */
    notifiedState: healthCheckStateEnum("notified_state").notNull().default("up"),
  },
  (t) => [index("health_check_state_due_idx").on(t.nextRunAt)],
);

export type HealthCheckStateRow = typeof healthCheckState.$inferSelect;

// ---------------------------------------------------------------------------
// status_page and its parts
// ---------------------------------------------------------------------------

export const statusPage = pgTable(
  "status_page",
  {
    id: text("id")
      .primaryKey()
      .$type<StatusPageId>()
      .$defaultFn(() => createId(ID_PREFIX.statusPage)),
    organizationId: organizationRef(),
    /** Path segment of the public URL, unique within the organization. */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    /** Six-digit hex. */
    accent: text("accent").notNull(),
    visibility: statusPageVisibilityEnum("visibility").notNull().default("private"),
    /** Null = draft. Set by `publish`, cleared by `unpublish`. */
    publishedAt: instant("published_at"),
    version,
    ...stamps,
  },
  (t) => [
    index("status_page_org_idx").on(t.organizationId),
    uniqueIndex("status_page_org_slug_uq").on(t.organizationId, t.slug),
  ],
);

export type StatusPageRow = typeof statusPage.$inferSelect;

/** The page a part belongs to; parts go with the page. */
const statusPageRef = () =>
  text("status_page_id")
    .notNull()
    .$type<StatusPageId>()
    .references(() => statusPage.id, { onDelete: "cascade" });

export const statusPageComponent = pgTable(
  "status_page_component",
  {
    id: text("id")
      .primaryKey()
      .$type<StatusPageComponentId>()
      .$defaultFn(() => createId(ID_PREFIX.statusPageComponent)),
    statusPageId: statusPageRef(),
    /** Denormalised from the page so every scope predicate is one column. */
    organizationId: organizationRef(),
    name: text("name").notNull(),
    /** Display order within the page, ascending. */
    position: integer("position").notNull(),
    /** The check whose observations will colour this row; null = manual only. */
    checkId: text("check_id")
      .$type<HealthCheckId>()
      .references(() => healthCheck.id, { onDelete: "set null" }),
    version,
    ...stamps,
  },
  (t) => [
    index("status_page_component_page_idx").on(t.statusPageId),
    index("status_page_component_org_idx").on(t.organizationId),
  ],
);

export type StatusPageComponentRow = typeof statusPageComponent.$inferSelect;

/** A link to a component from an incident or a maintenance window. */
const componentRef = () =>
  text("component_id")
    .notNull()
    .$type<StatusPageComponentId>()
    .references(() => statusPageComponent.id, { onDelete: "cascade" });

export const statusPageDomain = pgTable(
  "status_page_domain",
  {
    id: text("id")
      .primaryKey()
      .$type<StatusPageDomainId>()
      .$defaultFn(() => createId(ID_PREFIX.statusPageDomain)),
    statusPageId: statusPageRef(),
    organizationId: organizationRef(),
    /** Lowercase ASCII hostname. Install-wide unique (MONITORING.md §7.3). */
    hostname: text("hostname").notNull(),
    /** Ownership proof by the serving monitor. Null until that runtime exists. */
    verifiedAt: instant("verified_at"),
    createdAt: instant("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("status_page_domain_hostname_uq").on(t.hostname),
    index("status_page_domain_page_idx").on(t.statusPageId),
  ],
);

export type StatusPageDomainRow = typeof statusPageDomain.$inferSelect;

export const statusPageSubscriber = pgTable(
  "status_page_subscriber",
  {
    id: text("id")
      .primaryKey()
      .$type<StatusPageSubscriberId>()
      .$defaultFn(() => createId(ID_PREFIX.statusPageSubscriber)),
    statusPageId: statusPageRef(),
    organizationId: organizationRef(),
    /** Lowercase. Personal data: read only through `statusPage:subscribers`. */
    email: text("email").notNull(),
    /** Double opt-in (MONITORING.md §7.3). Null until delivery exists. */
    confirmedAt: instant("confirmed_at"),
    unsubscribedAt: instant("unsubscribed_at"),
    createdAt: instant("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("status_page_subscriber_page_email_uq").on(t.statusPageId, t.email),
    index("status_page_subscriber_org_idx").on(t.organizationId),
  ],
);

export type StatusPageSubscriberRow = typeof statusPageSubscriber.$inferSelect;

// ---------------------------------------------------------------------------
// incident + incident_update + incident_component
// ---------------------------------------------------------------------------

export const incident = pgTable(
  "incident",
  {
    id: text("id")
      .primaryKey()
      .$type<IncidentId>()
      .$defaultFn(() => createId(ID_PREFIX.incident)),
    organizationId: organizationRef(),
    title: text("title").notNull(),
    /** Mirrors the newest incident_update row's status. */
    status: incidentStatusEnum("status").notNull(),
    startedAt: instant("started_at").defaultNow().notNull(),
    /** Set when an update moves the status to `resolved`; cleared if reopened. */
    resolvedAt: instant("resolved_at"),
    /** Internal write-up. Never part of a public projection. */
    postmortem: text("postmortem").notNull().default(""),
    /** The probe observation that opened an automatic incident, once otterd
     *  reports one. Manual incidents leave it null. */
    openedByObservationId: text("opened_by_observation_id").$type<ProbeObservationId>(),
    version,
    ...stamps,
  },
  (t) => [index("incident_org_started_idx").on(t.organizationId, t.startedAt)],
);

export type IncidentRow = typeof incident.$inferSelect;

export const incidentUpdate = pgTable(
  "incident_update",
  {
    id: text("id")
      .primaryKey()
      .$type<IncidentUpdateId>()
      .$defaultFn(() => createId(ID_PREFIX.incidentUpdate)),
    incidentId: text("incident_id")
      .notNull()
      .$type<IncidentId>()
      .references(() => incident.id, { onDelete: "cascade" }),
    organizationId: organizationRef(),
    status: incidentStatusEnum("status").notNull(),
    /** Public text. Shown verbatim (escaped) on every page the incident touches. */
    message: text("message").notNull(),
    createdAt: instant("created_at").defaultNow().notNull(),
  },
  (t) => [index("incident_update_incident_created_idx").on(t.incidentId, t.createdAt)],
);

export type IncidentUpdateRow = typeof incidentUpdate.$inferSelect;

export const incidentComponent = pgTable(
  "incident_component",
  {
    incidentId: text("incident_id")
      .notNull()
      .$type<IncidentId>()
      .references(() => incident.id, { onDelete: "cascade" }),
    componentId: componentRef(),
  },
  (t) => [
    primaryKey({ columns: [t.incidentId, t.componentId] }),
    index("incident_component_component_idx").on(t.componentId),
  ],
);

// ---------------------------------------------------------------------------
// maintenance_window + maintenance_component
// ---------------------------------------------------------------------------

export const maintenanceWindow = pgTable(
  "maintenance_window",
  {
    id: text("id")
      .primaryKey()
      .$type<MaintenanceWindowId>()
      .$defaultFn(() => createId(ID_PREFIX.maintenanceWindow)),
    organizationId: organizationRef(),
    title: text("title").notNull(),
    /** Public notice text; may be empty. */
    message: text("message").notNull().default(""),
    startsAt: instant("starts_at").notNull(),
    endsAt: instant("ends_at").notNull(),
    version,
    ...stamps,
  },
  (t) => [index("maintenance_window_org_starts_idx").on(t.organizationId, t.startsAt)],
);

export type MaintenanceWindowRow = typeof maintenanceWindow.$inferSelect;

export const maintenanceComponent = pgTable(
  "maintenance_component",
  {
    maintenanceWindowId: text("maintenance_window_id")
      .notNull()
      .$type<MaintenanceWindowId>()
      .references(() => maintenanceWindow.id, { onDelete: "cascade" }),
    componentId: componentRef(),
  },
  (t) => [
    primaryKey({ columns: [t.maintenanceWindowId, t.componentId] }),
    index("maintenance_component_component_idx").on(t.componentId),
  ],
);
