import type { EnvironmentId, OrganizationId, ProjectId, ResourceId } from "@otterdeploy/shared/id";
import type { PublicRoute } from "@otterdeploy/shared/netbird-routes";

import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { organization } from "./auth";
import { project } from "./project";

const connection = () => ({
  managementUrl: text("management_url").notNull(),
  accountId: text("account_id").notNull(),
  clusterId: text("cluster_id").notNull(),
  suffix: text("suffix").notNull(),
  network: text("network").notNull(),
  groupIds: jsonb("group_ids").$type<string[]>().notNull(),
});

export const netbirdProject = pgTable("netbird_project", {
  projectId: text("project_id")
    .$type<ProjectId>()
    .primaryKey()
    .references(() => project.id, { onDelete: "cascade" }),
  ...connection(),
});

// Durable intent doubles as the work queue. The original owner and remote ID
// must survive project / stack / child deletion until withdrawal is confirmed.
// Preserve the organization (and its encrypted credential) during that window.
export const netbirdBinding = pgTable(
  "netbird_binding",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .$type<OrganizationId>()
      .notNull()
      .references(() => organization.id, { onDelete: "restrict" }),
    projectId: text("project_id").$type<ProjectId>().notNull(),
    environmentId: text("environment_id").$type<EnvironmentId>(),
    // A git stack can be queued before its children exist. Resolve its stable
    // Compose key once, then never silently transfer ownership to another child.
    ownerId: text("owner_id").$type<ResourceId>().notNull(),
    child: text("child").notNull().default(""),
    resourceId: text("resource_id").$type<ResourceId>(),
    ...connection(),
    domain: text("domain").notNull(),
    domainVerifiedAt: timestamp("domain_verified_at", { withTimezone: true }),
    publicRoutes: jsonb("public_routes").$type<PublicRoute[]>().notNull().default([]),
    imported: boolean("imported").notNull().default(false),
    requestedPort: integer("requested_port"),
    host: text("host"),
    port: integer("port"),
    enabled: boolean("enabled").notNull().default(true),
    remoteId: text("remote_id"),
    revision: integer("revision").notNull().default(1),
    observedRevision: integer("observed_revision").notNull().default(0),
    status: text("status", { enum: ["pending", "active", "removing", "error"] })
      .notNull()
      .default("pending"),
    lastError: text("last_error"),
    attempts: integer("attempts").notNull().default(0),
    nextCheck: timestamp("next_check", { withTimezone: true }).notNull().defaultNow(),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("netbird_endpoint").on(t.ownerId, t.child),
    uniqueIndex("netbird_resource").on(t.resourceId),
    uniqueIndex("netbird_domain").on(t.domain),
    index("netbird_due").on(t.nextCheck),
    index("netbird_project_bindings").on(t.projectId),
  ],
);
