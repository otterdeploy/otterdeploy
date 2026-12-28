import type { BuildConfig, ImageBuilder } from "@otterdeploy/shared/build-config";
import type {
  ComposeExposed,
  ComposeFile,
  ComposeServiceSummary,
} from "@otterdeploy/shared/compose";
import type { ContainerOptions } from "@otterdeploy/shared/container-options";
import type {
  ReleasePhase,
  ReleaseState,
  ReleaseStep,
} from "@otterdeploy/shared/deployment-release";
import type { FrameworkKind } from "@otterdeploy/shared/framework";
import type {
  DeploymentId,
  EnvironmentId,
  GitRepoId,
  OrganizationId,
  PreviewId,
  ProjectEnvSubscriptionId,
  ProjectEnvVarId,
  ProjectId,
  ResourceId,
  ServerId,
  ServiceEnvVarId,
  ServiceMountId,
  ServicePortId,
  StackEnvVarId,
} from "@otterdeploy/shared/id";
import type { JsonObject } from "@otterdeploy/shared/json";

import { ID_PREFIX, createId } from "@otterdeploy/shared/id";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  type PgTableExtraConfigValue,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { organization, user } from "./auth";

export const projectStatusEnum = pgEnum("project_status", ["draft", "valid", "invalid"]);

type EnvId = EnvironmentId;

/**
 * User-supplied overrides for `nixpacks build`. Mirrors the subset of the
 * Nixpacks CLI surface we expose in the UI; runtime values get translated
 * to CLI args by the builder.
 *
 *  - `buildCmd` / `startCmd`: override Nixpacks' auto-detected commands
 *  - `packages`: extra Nix packages to install
 *  - `aptPackages`: extra apt packages (Debian-based default base image)
 *  - `installCmd`: override the install phase
 *  - `env`: build-time env vars (separate from runtime, those live on
 *    the service resource)
 */
export interface NixpacksConfig {
  buildCmd?: string;
  startCmd?: string;
  installCmd?: string;
  packages?: string[];
  aptPackages?: string[];
  env?: Record<string, string>;
}

export const project = pgTable(
  "project",
  {
    id: text("id")
      .primaryKey()
      .$type<ProjectId>()
      .$defaultFn(() => createId(ID_PREFIX.project)),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Slug is unique per organization, not globally. Two orgs can each have
    // a project named "web". Enforced by the (organization_id, slug) unique
    // index below.
    slug: text("slug").notNull(),
    // Where an imported project came from, e.g. `coolify:<project uuid>`; NULL
    // for a project created here. The platform import reads it to recognise a
    // project it already imported, so re-running an import does not create a
    // `-2` copy of every project. Unique per organization.
    importedFrom: text("imported_from"),
    // The project's MAIN environment. Must be one of this project's own
    // environments: enforced by `project_main_environment_in_project_fk`
    // below. NULL only after that environment was deleted (env/queries.ts
    // clears the pointer first, in the same transaction).
    environmentId: text("environment_id").$type<EnvId>(),
    // Declarative stack file (compose-compatible YAML with x-otterdeploy
    // extensions). Source of truth migration: Phase 1 ships the column
    // empty; subsequent phases populate + apply it. `stackFileVersion` is
    // a monotonic counter used for optimistic locking on writes.
    // Dedicated build server for every service in this project, unless the
    // service overrides it. NULL = build wherever the default builder runs
    // (the shared lane), which is what every install starts on.
    //
    // Set = builds are enqueued onto that server's lane and the image is
    // pushed to a registry for the run nodes to pull. See
    // packages/api/src/lib/build-target.ts for the resolution order and
    // docs/designs/server-onboarding.md for why the target is assigned
    // explicitly rather than inferred from resource placement (placement
    // cannot express "build here, run there").
    //
    // FK-less, like placementServerId (resource is org-scoped through project,
    // server is org-scoped directly: no single parent to cascade from). The
    // server-delete path clears it explicitly (routers/server/queries.ts):
    // losing the build box must fall back to the default lane, never orphan
    // the project's builds on a queue whose builder is gone.
    buildServerId: text("build_server_id").$type<ServerId>(),
    stackFile: text("stack_file"),
    stackFileVersion: integer("stack_file_version").notNull().default(0),
    lastAppliedFile: text("last_applied_file"),
    lastAppliedAt: timestamp("last_applied_at"),
    // JSON-native declarative manifest: CLI-facing source of truth.
    // Lives alongside `stackFile` while the compose-shaped storage is
    // phased out; the renderer can still emit compose from this column.
    // `manifestVersion` is a monotonic counter for optimistic locking on
    // writes (separate from stackFileVersion so a YAML edit and a JSON
    // edit don't accidentally race).
    manifest: jsonb("manifest").$type<JsonObject | null>(),
    manifestVersion: integer("manifest_version").notNull().default(0),
    lastAppliedManifest: jsonb("last_applied_manifest").$type<JsonObject | null>(),
    lastManifestAppliedAt: timestamp("last_manifest_applied_at"),
    // Per-project domain override. When set + verified, this project's
    // resources land under it instead of the org's baseDomain. E.g. a
    // service `web` lands at `web.<customDomain>` (no project slug, since
    // the apex IS the project). Falls through to org.baseDomain when null.
    customDomain: text("custom_domain"),
    customDomainVerifiedAt: timestamp("custom_domain_verified_at"),
    customDomainVerifyToken: text("custom_domain_verify_token"),
    // Git source + image target moved to the SERVICE (service_resource). Each
    // git service owns its own repo/branch/image now, so two services in one
    // project can build from two different repos. The project no longer carries
    // a repo binding. See docs/designs (per-service source) + service_resource.
    nixpacksConfig: jsonb("nixpacks_config").$type<NixpacksConfig | null>().default(null),
    // Operator-arranged graph layout: node id (`${kind}:${name}`) → {x,y}.
    // Keyed by node id (not resourceId) so a position set on a pending node
    // carries over when the resource lands. The id is stable across that
    // handover. Shared per project; nodes with no saved position fall back to
    // dagre auto-layout. Written by `project.saveGraphLayout`.
    graphLayout: jsonb("graph_layout")
      .$type<Record<string, { x: number; y: number }>>()
      .notNull()
      .default({}),
    // better-auth's seat counter for teams, which are modelled on this table
    // (>=1.7 checks its columns at boot). Not a count the product reads: the
    // endpoints that would change it are closed (TEAM_WRITE_PATHS).
    memberCount: integer("member_count").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  // Annotated: the main-environment foreign key below references
  // `environment`, which references `project` back, and TypeScript cannot
  // infer a cycle.
  (table): PgTableExtraConfigValue[] => [
    // GLOBAL, not per org: the slug alone names the project's
    // runtime objects on the shared swarm (`od-<slug>-<service>`, the project
    // network, volumes), none of which carry the organization, so two orgs
    // sharing a slug would share those objects. Migration
    // 20261006191815_global_project_slugs resolves pre-existing duplicates.
    uniqueIndex("project_slug_unique").on(table.slug),
    index("project_organization_id_idx").on(table.organizationId),
    // One project per imported source per organization: a concurrent second
    // import of the same source fails its insert instead of duplicating it.
    uniqueIndex("project_imported_from_unique").on(table.organizationId, table.importedFrom),
    // The main-environment pointer names an environment that
    // exists AND belongs to this project. Composite for the same reason as
    // `resource_environment_in_project_fk`: an id that exists in ANOTHER
    // project (or is still unclaimed) dangles just the same. A NULL pointer is
    // not checked (MATCH SIMPLE).
    //
    // Not deferrable (drizzle cannot declare it), so project.create writes in
    // an order that never needs it: project with no pointer, then its
    // environment, then the pointer (queries/project.ts). NO ACTION on delete:
    // env delete clears the pointer first, and a project delete removes both
    // rows in one statement.
    foreignKey({
      name: "project_main_environment_in_project_fk",
      columns: [table.id, table.environmentId],
      foreignColumns: [environment.projectId, environment.id],
    }),
  ],
);

export const teamMember = pgTable(
  "team_member",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // better-auth's own duplicate guard (>=1.7); null on older rows.
    membershipKey: text("membership_key").unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("team_member_team_id_idx").on(table.teamId),
    index("team_member_user_id_idx").on(table.userId),
  ],
);

// Persistent = operator-managed, long-lived (production / staging). Preview =
// ephemeral, one per open PR, machine-managed + auto-torn-down. See
// docs/designs/pr-previews.md.
// Environments are USER-CREATED contexts only (Development / Staging /
// Production): named variable scopes the operator manages. PR previews are
// deliberately NOT environments: they live in the `preview` table below and
// scope their rows via `previewId` columns, so they can never surface in
// environment UI (switcher, variables tabs, pickers) by construction.
export const environment = pgTable(
  "environment",
  {
    id: text("id")
      .primaryKey()
      .$type<EnvironmentId>()
      .$defaultFn(() => createId(ID_PREFIX.environment)),
    projectId: text("project_id")
      .$type<ProjectId>()
      .references(() => project.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    // Environment-wide deployment protection. True ⇒ every route serving a
    // resource in this environment renders behind the auth wall, whatever the
    // route's own `protected` flag says.
    //
    // A FLOOR, not a default. A default would be copied onto each route at
    // creation and could then be turned off one route at a time, which is the
    // failure this exists to prevent: an environment is private because of
    // what it holds (seed data, a copy of production, a half-finished
    // feature), and that is a property of the environment, not of whichever
    // route happened to be created last. Raising the floor protects the routes
    // that already exist AND every route added later, with no second step to
    // forget. A route may still opt itself IN independently, so lowering the
    // floor never silently exposes a route the operator locked deliberately.
    protected: boolean("protected").notNull().default(false),
    // The organization a STANDALONE environment (project_id NULL) was created
    // by, and so the only one whose `project.create` may claim it.
    // A standalone row has no project, so without this nothing tied it to an
    // org, and any org that learned the id could adopt it as its own main
    // environment. Cleared when the environment is claimed: from then on the
    // org is the project's, and only the project's (CHECK below). A standalone
    // row created before this column existed has NULL here and is claimable by
    // no one; the client simply makes a fresh one.
    claimableByOrganizationId: text("claimable_by_organization_id")
      .$type<OrganizationId>()
      .references(() => organization.id, { onDelete: "cascade" }),
    // What THIS environment last applied: the whole manifest document as it
    // stood (base plus every environment block), and the same document
    // resolved for this environment. Kept per environment because the
    // project's `last_applied_manifest` is written by whichever environment
    // applied last, and an environment's pending changes are only legible
    // against its own apply. The resolved copy is what a delete must find a
    // resource in; the document is what a discard here reverts toward.
    appliedManifest: jsonb("applied_manifest").$type<JsonObject | null>(),
    appliedManifestResolved: jsonb("applied_manifest_resolved").$type<JsonObject | null>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("environment_project_id_idx").on(table.projectId),
    check(
      "environment_claimable_only_while_standalone",
      sql`${table.projectId} IS NULL OR ${table.claimableByOrganizationId} IS NULL`,
    ),
    uniqueIndex("environment_project_slug_unique").on(table.projectId, table.slug),
    // Redundant as a uniqueness rule (`id` alone is the key) and there for one
    // reason: it is the target of `resource_environment_in_project_fk` and
    // `project_main_environment_in_project_fk`, which have to name (project,
    // environment) together so a resource, or a project's main pointer, can
    // only name an environment of its OWN project.
    unique("environment_project_id_id_unique").on(table.projectId, table.id),
  ],
);

export const previewStateEnum = pgEnum("preview_state", ["active", "closed"]);

/**
 * A PR preview: a first-class entity bound to (project, repo, PR#), NOT an
 * environment. One row per open PR; `previewId` columns on deployment /
 * proxy_route / resource scope a preview's containers, routes and opt-in DB
 * branches to it. Services opt in via serviceResource.previewsEnabled;
 * databases opt in via databaseResource.previewBranching (unbranched refs
 * resolve to the base database).
 */
export const preview = pgTable(
  "preview",
  {
    id: text("id")
      .primaryKey()
      .$type<PreviewId>()
      .$defaultFn(() => createId(ID_PREFIX.preview)),
    projectId: text("project_id")
      .notNull()
      .$type<ProjectId>()
      .references(() => project.id, { onDelete: "cascade" }),
    // gitRepoId FK enforced app-side to avoid a cross-schema import cycle
    // (same idiom the old environment provenance columns used).
    gitRepoId: text("git_repo_id").notNull().$type<GitRepoId>(),
    prNumber: integer("pr_number").notNull(),
    prNodeId: text("pr_node_id"),
    // PR presentation metadata, refreshed on every pull_request event. All
    // nullable: previews created before this existed (and any provider whose
    // payload omits a field) simply render without it rather than blocking the
    // preview. Never used for identity or routing. That stays (repo, number).
    prTitle: text("pr_title"),
    prAuthorLogin: text("pr_author_login"),
    prAuthorAvatarUrl: text("pr_author_avatar_url"),
    /** Canonical web URL of the PR itself, for a one-click hop to GitHub. */
    prUrl: text("pr_url"),
    /** Plain head branch name (`feat/checkout-v2`): GitHub's pr.head.ref. */
    branch: text("branch").notNull(),
    headSha: text("head_sha").notNull(),
    /** Repo-qualified suffix (`<repoSlug>-pr-<n>`) naming the preview's
     *  containers, volumes and hosts: byte-identical at create and teardown. */
    slug: text("slug").notNull(),
    state: previewStateEnum("state").notNull().default("active"),
    // Paused = containers stopped to free resources but the preview + routes
    // are kept; resume rolls it back from the last built image. Distinct from
    // state='closed' (torn down, PR done).
    paused: boolean("paused").notNull().default(false),
    // Idle GC: the hourly cleanup cron tears the preview down past this instant
    // even if the PR stays open. NULL = pinned (keep-alive), never auto-reaped.
    autoTeardownAt: timestamp("auto_teardown_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("preview_project_id_idx").on(table.projectId),
    // A (repo, PR) maps to at most one preview. Keyed by gitRepoId too so
    // repo-A PR#5 and repo-B PR#5 in the same project don't collide.
    uniqueIndex("preview_project_repo_pr_unique").on(
      table.projectId,
      table.gitRepoId,
      table.prNumber,
    ),
  ],
);

// service
// database
export const resourceTypeEnum = pgEnum("resource_type", [
  "database",
  "service",
  // A Docker Compose stack: one resource that fans out to N swarm services.
  // Config lives in `compose_resource`. See docs/designs/compose.md.
  "compose",
]);
export const resourceStatusEnum = pgEnum("resource_status", ["draft", "valid", "invalid"]);
export const resource = pgTable(
  "resource",
  {
    id: text("id")
      .primaryKey()
      .$type<ResourceId>()
      .$defaultFn(() => createId(ID_PREFIX.resource)),
    projectId: text("project_id")
      .notNull()
      .$type<ProjectId>()
      .references(() => project.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: resourceTypeEnum("type").notNull(),
    status: resourceStatusEnum("status").notNull().default("draft"),
    // Environment scoping. NULL = base resource (and, after the backfill, the
    // project's MAIN environment. Main is represented as base so existing
    // container/volume/host names never change; see lib/environment/scoping.ts).
    // Set = a resource owned by that environment, which must be one of THIS
    // project's: enforced by `resource_environment_in_project_fk` below.
    environmentId: text("environment_id").$type<EnvId>(),
    // Preview scoping. NULL = base resource (the normal case); set = a
    // preview-scoped instance such as an opt-in DB branch. The variable
    // resolver prefers the preview-scoped row, then the environment-scoped
    // row, then falls back to the base: narrowest scope that owns a row wins.
    previewId: text("preview_id").$type<PreviewId>(),
    // Provenance for a branched resource (e.g. a COW db branch). Self-referential
    // FK enforced app-side (same idiom as project.gitRepoId).
    branchedFromResourceId: text("branched_from_resource_id").$type<ResourceId>(),
    // Pin this resource to one server. NULL = let the scheduler place it
    // anywhere, which is the default and the right choice for stateless work.
    // Set = a hard swarm placement constraint, which also means NO failover:
    // if that node dies the task waits rather than moving, because its volume
    // does not move with it. Cleared (not cascaded) if the server is removed,
    // so the resource falls back to being schedulable rather than unplaceable.
    placementServerId: text("placement_server_id").$type<ServerId>(),
    /**
     * Which runtime owns this resource's workloads: `legacy` (the Docker or
     * Swarm driver) or `otterd`. Expand-only: a migration moves a resource
     * from one to the other, and only its owner may change what runs.
     */
    runtimeOwner: text("runtime_owner").notNull().default("legacy"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    // One partial unique per scope. A scoped row deliberately REUSES the base
    // name: that is what makes a name-based `${{…}}` ref re-resolve to the
    // scoped copy, so the three cannot share an index.
    //
    // Base: both scope columns null. Unchanged in meaning from before the
    // environment column existed, because every pre-existing row has
    // environment_id NULL; the added clause matches them all.
    uniqueIndex("resource_project_name_base_unique")
      .on(table.projectId, table.name)
      .where(sql`preview_id is null and environment_id is null`),
    // Environment-scoped: unique per (project, environment, name).
    uniqueIndex("resource_project_name_env_unique")
      .on(table.projectId, table.environmentId, table.name)
      .where(sql`environment_id is not null and preview_id is null`),
    // Preview-scoped: unique per (project, preview, name). Keyed on the preview
    // alone and not the environment, since a preview already belongs to exactly
    // one, including the environment would allow two rows that the resolver
    // could not choose between.
    uniqueIndex("resource_project_name_preview_unique")
      .on(table.projectId, table.previewId, table.name)
      .where(sql`preview_id is not null`),
    index("resource_project_id_idx").on(table.projectId),
    index("resource_preview_id_idx").on(table.previewId),
    index("resource_environment_id_idx").on(table.environmentId),
    // A resource's environment exists AND belongs to the resource's
    // own project. Without it a bad id was writable, and a row carrying one
    // matches no scoped read (`environment_id = <the one being viewed>`), so it
    // vanished from every list while its container kept running and its name
    // stayed taken. Composite rather than `environment_id -> environment.id`
    // alone, because an id that exists in ANOTHER project (or org) strands the
    // row just the same. A NULL environment_id is not checked (MATCH SIMPLE),
    // which is the unstamped-means-main rows the read path still honours.
    //
    // NO ACTION on delete, deliberately not CASCADE: deleting an environment
    // that still owns resources is refused, which is what the application
    // already does (env/queries.ts deletes the owned resources first, in the
    // same transaction, only when the operator asked for the cascade). A
    // project delete still works: both rows go with the project.
    foreignKey({
      name: "resource_environment_in_project_fk",
      columns: [table.projectId, table.environmentId],
      foreignColumns: [environment.projectId, environment.id],
    }),
  ],
);

export const databaseEngineEnum = pgEnum("database_engine", [
  "postgres",
  "redis",
  "mariadb",
  "mongodb",
  "clickhouse",
]);

// Strategy a COW database branch was materialized with (shared value set with
// the SnapshotDriver zod schema in runtime/snapshot). `zfs` clones the volume;
// `copy` is the logical dump+restore fallback. See docs/designs/pr-previews.md §3.3.
export const branchStrategyEnum = pgEnum("branch_strategy", ["zfs", "copy"]);

export const databaseResource = pgTable(
  "database_resource",
  {
    resourceId: text("resource_id")
      .primaryKey()
      .$type<ResourceId>()
      .references(() => resource.id, { onDelete: "cascade" }),
    engine: databaseEngineEnum("engine").notNull().default("postgres"),
    databaseName: text("database_name").notNull(),
    username: text("username").notNull(),
    password: text("password").notNull(),
    // Gate for whether the public hostname is actually fronted by the
    // Caddy proxy. The hostname is always computed (deterministic from
    // name + project slug) so flipping to true later is a no-op for the
    // schema; only the proxy route registration depends on this flag.
    publicEnabled: boolean("public_enabled").notNull().default(false),
    publicHostname: text("public_hostname").notNull(),
    publicPort: integer("public_port").notNull().default(443),
    publicConnectionString: text("public_connection_string").notNull(),
    internalHostname: text("internal_hostname").notNull(),
    // Container + volume names, computed ONCE at create and read everywhere
    // after (od-jwx). Services have carried their own `serviceName` since the
    // start; databases recomputed theirs from {engine, projectSlug,
    // resourceName} at 78 call sites, so there was no single place to make the
    // name environment-aware — and a staging `postgres` collided with
    // production's.
    //
    // NULLABLE, and readers fall back to the same computation that produced
    // today's names. That is what makes this safe to land without a backfill:
    // an existing row keeps addressing the container it already has, because
    // the fallback IS the old function. Only rows created after the scope
    // lands carry a stored value.
    serviceName: text("service_name"),
    volumeName: text("volume_name"),
    internalPort: integer("internal_port").notNull().default(5432),
    internalConnectionString: text("internal_connection_string").notNull(),
    upstreamHost: text("upstream_host").notNull(),
    upstreamPort: integer("upstream_port").notNull().default(5432),
    caddyLayer4Snippet: text("caddy_layer4_snippet").notNull(),
    engineConfig: jsonb("engine_config").$type<JsonObject>().notNull().default({}),
    // User-editable env vars injected into the Postgres container alongside
    // the derived POSTGRES_USER / PASSWORD / DB. Used for tuning knobs like
    // POSTGRES_INITDB_ARGS, TZ, LANG, POSTGRES_HOST_AUTH_METHOD, etc.
    // Setting or unsetting triggers a swarm task update (~5s downtime).
    extraEnv: jsonb("extra_env").$type<Record<string, string>>().notNull().default({}),
    // Keys in `extraEnv` that the operator marked sensitive. Display-only
    // hint: the value still travels the same wire path. Reveal in the UI
    // is gated by this list; copy/paste audit can also key off it.
    secretKeys: jsonb("secret_keys").$type<string[]>().notNull().default([]),
    // Enabled Postgres extensions (canonical `CREATE EXTENSION` names, e.g.
    // "pgcrypto", "vector", "postgis"). Non-contrib entries also drive the
    // service image: see packages/shared/postgres-extensions. Empty for
    // non-postgres engines. Changing this rolls the service (image may
    // change) and runs CREATE/DROP EXTENSION against the live database.
    extensions: jsonb("extensions").$type<string[]>().notNull().default([]),
    // Opt-in: branch this database into PR previews (dump/restore or COW copy
    // per DB). Default OFF: an unbranched database is shared by previews via
    // the resolver's base fallback, so a PR costs no extra data copy.
    previewBranching: boolean("preview_branching").notNull().default(false),
    // COW branch bookkeeping. NULL branchStrategy = a base (unbranched) database.
    // When set, this row is a preview-scoped branch of another database; see
    // resource.branchedFromResourceId for provenance.
    branchStrategy: branchStrategyEnum("branch_strategy"),
    // ZFS snapshot name the branch was cloned from. Needed to destroy the
    // snapshot on teardown. NULL for the `copy` strategy (no snapshot exists).
    branchSnapshotRef: text("branch_snapshot_ref"),
    // Pre-migration Docker `local` volume name, for rows whose bytes still live
    // in /var/lib/docker/volumes/<name>. NULL once on the managed volumeDir path.
    legacyVolumeName: text("legacy_volume_name"),
    // ── Shared servers ──────────────────────────────────────────────────
    //
    // NULL  = this row IS its own server: one container, one volume, the
    //         shape every database had before hosting existed. Untouched.
    // Set   = this row is a logical database living INSIDE another
    //         database_resource's container. It has no container, no volume
    //         and no placement of its own; `internalHostname` / `internalPort`
    //         are copies of the host's, and `databaseName` / `username` /
    //         `password` are its own credentials on that server.
    //
    // Deliberately NOT a foreign key, matching `branchedFromResourceId`
    // above. A RESTRICT here would fire during an ordinary project delete
    // (resource → database_resource cascades don't promise an order), and a
    // CASCADE would silently drop a tenant row while its database is still
    // live on the host. The invariant that matters — a host cannot be
    // deleted while it still has tenants — is enforced in resource-delete.ts,
    // where it can be reported to the operator instead of aborting a
    // transaction.
    hostResourceId: text("host_resource_id").$type<ResourceId>(),
    // Per-tenant cap on concurrent connections, applied at the engine
    // (`ALTER DATABASE … CONNECTION LIMIT` / `ALTER USER … MAX_USER_CONNECTIONS`).
    // NULL = uncapped, which is right for a dedicated server and wrong for a
    // busy one: on a shared host one runaway pool can starve every other
    // tenant of the server's ~100 connection slots.
    connectionLimit: integer("connection_limit"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    // databaseName / username are NOT globally unique: a COW branch reuses its
    // source's db name + user (Postgres ignores POSTGRES_* on a non-empty
    // PGDATA), and they only need to be unique *within a container*, which is
    // guaranteed by construction. Plain indexes for lookup. See §3.6.
    index("database_resource_database_name_idx").on(table.databaseName),
    index("database_resource_username_idx").on(table.username),
    // Hostnames stay globally unique. Branches get distinct ones.
    // Tenant lookup by host: the host page lists them, and delete refuses
    // while any exist, so this is read on every host teardown.
    index("database_resource_host_resource_id_idx").on(table.hostResourceId),
    uniqueIndex("database_resource_public_hostname_unique").on(table.publicHostname),
    uniqueIndex("database_resource_internal_hostname_unique").on(table.internalHostname),
  ],
);

/**
 * Credentials minted for a database that's STAGED in the manifest but not yet
 * provisioned. A database's identity (db name, username, hostname) is
 * deterministic from its name; only the password is random, so we generate it
 * the moment the operator adds the database, store it here, and show the real
 * connection details in the pending panel. At Deploy the provisioner reuses
 * this exact password, so what the operator copied pre-deploy keeps working.
 *
 * The row is transient: deleted once the real `database_resource` row exists
 * (post-provision) or when the staged change is discarded. Keyed by
 * (projectId, name): the same identity the manifest uses for the entry.
 */
export const databaseDraftCredential = pgTable(
  "database_draft_credential",
  {
    projectId: text("project_id")
      .notNull()
      .$type<ProjectId>()
      .references(() => project.id, { onDelete: "cascade" }),
    // Manifest resource name (the `databases[name]` key).
    name: text("name").notNull(),
    // Random password generated at stage time, reused verbatim at deploy.
    password: text("password").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.name] })],
);

export const serviceRestartConditionEnum = pgEnum("service_restart_condition", [
  "none",
  "on-failure",
  "any",
]);

/**
 * Where a service's image comes from.
 *
 *   image: pre-built image pulled from a registry. `serviceResource.image`
 *            is the source of truth; the swarm provisioner uses it directly.
 *            This is what every service created before the build pipeline
 *            landed is set to.
 *
 *   git: built by apps/builder from the project's git binding. The
 *            wizard creates the row with `image` set to a `pending:…`
 *            placeholder; the first build pushes a real tag and bumps the
 *            column to it. Swarm provisioning is deferred until then so a
 *            placeholder pull never reaches the daemon.
 */
export const serviceSourceEnum = pgEnum("service_source", ["image", "git", "upload"]);

export const serviceResource = pgTable(
  "service_resource",
  {
    resourceId: text("resource_id")
      .primaryKey()
      .$type<ResourceId>()
      .references(() => resource.id, { onDelete: "cascade" }),

    image: text("image").notNull(),
    imageDigest: text("image_digest"),
    command: text("command").array(),
    entrypoint: text("entrypoint").array(),

    // How this service is sourced. See serviceSourceEnum above. Pre-build-
    // pipeline services default to "image" so the swarm provisioner keeps
    // working unchanged.
    source: serviceSourceEnum("source").notNull().default("image"),
    // Monorepo support: when source = "git" or "upload", the path within the
    // repo/tarball to hand to the builder. Null = root.
    sourceSubdir: text("source_subdir"),
    // Framework/language detected at build time (next/vite/go/python/…), used
    // by the graph to render the service's brand logo. Captured by the builder
    // from the cloned repo + railpack's analysis (NOT from the git API) and
    // stored here so the graph reads it without any network call. Null until
    // the first successful build, or when nothing recognisable was detected.
    framework: text("framework").$type<FrameworkKind>(),
    // Which builder produced `image` (the resolved one: `auto` lands here as
    // railpack or dockerfile). Written by the builder with the image itself;
    // null for a pulled image or a row last built before this column. The
    // runtime spec reads it to run an exec-form command behind Railpack's
    // `bash -c` entrypoint correctly.
    imageBuilder: text("image_builder").$type<ImageBuilder>(),

    replicas: integer("replicas").notNull().default(1),
    // Pre-pause desired replica count. Non-null = the service is PAUSED
    // (operator scaled it to zero via service.pause); resume restores this
    // count and clears the column. Null = not paused. Including a service
    // an operator manually set to 0 replicas, which is honest "scaled to
    // zero", not paused.
    pausedReplicas: integer("paused_replicas"),

    restartCondition: serviceRestartConditionEnum("restart_condition")
      .notNull()
      .default("on-failure"),
    restartMaxAttempts: integer("restart_max_attempts"),
    restartDelayMs: integer("restart_delay_ms").notNull().default(5000),
    // Window (ms) over which restartMaxAttempts is counted when
    // restartCondition = "on-failure". Outside the window the failure
    // counter resets. Maps to docker swarm `restart_policy.window`.
    restartWindowMs: integer("restart_window_ms"),

    // How long the runtime waits between the stop signal and the kill when it
    // stops this container (a redeploy, a stop, the host shutting down).
    // Null = the runtime's default for the kind of service (longer when it
    // keeps a volume, so a database finishes its checkpoint).
    // Seeded from a compose file's `stop_grace_period`.
    stopGracePeriodMs: integer("stop_grace_period_ms"),
    // Who the container runs as (compose `user`): a name or id the image knows,
    // `uid:gid` included. Null = the image's own USER.
    containerUser: text("container_user"),
    // How the container is set up beyond that (compose `shm_size`, `ulimits`,
    // `cap_add`, ...). Null = never asked, which for a stack's child also means
    // it was last deployed before its file's `hostname` was honoured.
    containerOptions: jsonb("container_options").$type<ContainerOptions>(),
    // The signal that asks the process to stop (compose `stop_signal`). Null =
    // the image's own STOPSIGNAL (Postgres: SIGINT), else SIGTERM.
    stopSignal: text("stop_signal"),

    healthcheckCmd: text("healthcheck_cmd").array(),
    healthcheckIntervalMs: integer("healthcheck_interval_ms"),
    healthcheckTimeoutMs: integer("healthcheck_timeout_ms"),
    healthcheckRetries: integer("healthcheck_retries"),
    healthcheckStartMs: integer("healthcheck_start_ms"),

    cpuLimit: numeric("cpu_limit", { precision: 4, scale: 2 }),
    memoryLimitMb: integer("memory_limit_mb"),
    cpuReservation: numeric("cpu_reservation", { precision: 4, scale: 2 }),
    memoryReservationMb: integer("memory_reservation_mb"),
    // Extended resource limits: match the manifest schema additions.
    // diskLimitMb is enforced via container --storage-opt size on docker
    // engines that support it; swapLimitMb maps to memory-swap; pidsLimit
    // maps to --pids-limit / deploy.resources.limits.pids.
    diskLimitMb: integer("disk_limit_mb"),
    swapLimitMb: integer("swap_limit_mb"),
    pidsLimit: integer("pids_limit"),

    // Lifecycle hooks. Each runs once in a throwaway container off the
    // freshly-built image, on the project network, with the resolved env.
    // Exec form: text[] is ONE command's argv (`sh -c <line>` for a shell
    // line). Older rows hold whole shell lines instead and
    // still run one per entry; @otterdeploy/shared/deploy-hook reads both.
    //   preDeploy: after the build, BEFORE the new replicas take traffic.
    //                A non-zero exit aborts the rollout. Use: db migrations.
    //   postDeploy: after the new task reaches running. Use: cache warmup,
    //                smoke checks, deploy pings.
    preDeploy: text("pre_deploy").array(),
    postDeploy: text("post_deploy").array(),

    // Build configuration for git-sourced services. Stored as jsonb so
    // the builder set can grow without DDL churn. Null for image-sourced
    // services. The discriminated `BuildConfig` shape is defined in
    // `@otterdeploy/shared/build-config` so the api/zod schema, the DB
    // type, and the service handler inputs all share one definition.
    buildConfig: jsonb("build_config").$type<BuildConfig>(),
    // Per-service build-server override. NULL = inherit the project's
    // `buildServerId`, which itself defaults to "build wherever the default
    // builder runs". Set = THIS service builds on that server even when the
    // rest of the project doesn't, which is the case for one heavy app that
    // needs its own box.
    //
    // Distinct from `placementServerId`: that pins where the container RUNS.
    // Separating them is the whole point of a dedicated builder - build on the
    // 4 GB box, run on the node that serves traffic. Because they can differ,
    // a build server requires a registry so the run node can pull the image
    // (enforced in packages/api/src/lib/build-target.ts).
    //
    // FK-less and cleared on server delete, same as the project column: a
    // removed build box falls back to the default lane rather than orphaning
    // builds on a queue nothing drains.
    buildServerId: text("build_server_id").$type<ServerId>(),

    // Per-service git source binding. A git-sourced service owns its own repo +
    // branch (NOT the project's) so two services in one project can build from
    // two different repos. A push to `branch` of `gitRepoId` deploys just the
    // services bound to that (repo, branch) pair. Null for image-sourced
    // services, or a git service not yet bound (lands pending:initial, build
    // fails clearly until bound). branch is nullable. Resolve the effective
    // branch at read time via `branch ?? repo.defaultBranch ?? "main"`. FK to
    // git_repo enforced app-side (cross-schema import cycle; see git.ts).
    gitRepoId: text("git_repo_id").$type<GitRepoId>(),
    branch: text("branch"),
    // Per-service image target: fully-qualified image name (no tag) the builder
    // pushes to; the builder appends <sha> + :latest. Null = registry-less local
    // build (image stays in the host daemon, the default). The push credential
    // is matched from the shared container_registry library by this string's
    // host at build time, so the manifest carries no opaque registry id.
    imageRepository: text("image_repository"),
    // Opt-in gate for PR preview deployments, per service (the preview unit is
    // the resource, not the project: a project may host several git services
    // and only some should follow PRs). When false (default), a pull_request
    // webhook for this service's repo doesn't rebuild it; the preview env is
    // created only when at least one bound service opted in. Teardown on PR
    // close is NOT gated, so disabling never strands a running preview.
    previewsEnabled: boolean("previews_enabled").notNull().default(false),

    internalHostname: text("internal_hostname").notNull(),
    serviceName: text("service_name").notNull(),
    networkName: text("network_name").notNull(),
    // Extra operator-created docker networks (NAMES, not ids — specs speak
    // names) this service joins IN ADDITION to its always-on project network
    // (`networkName` above). The project network is never detachable: Caddy
    // routing depends on it — public reachability is governed by
    // `publicEnabled`, not by network membership (detaching the default
    // network is deliberately not a "private service" mechanism here).
    // Applied on the next deploy; a name that no longer resolves to a live
    // network is skipped with a log line, never a hard failure.
    extraNetworks: jsonb("extra_networks").$type<string[]>().notNull().default([]),

    publicEnabled: boolean("public_enabled").notNull().default(false),
    publicDomain: text("public_domain"),

    // Is the env on screen the env the container runs? A container's env is
    // fixed when its spec is written, so a saved variable is not live until
    // the next roll (the Variables tab could not say which).
    // `envChangedAt` is stamped by every write to this service's own env rows
    // (routers/service/queries/env.ts); `envAppliedAt` by every spec write
    // that resolved env (redeployOne / provisionFresh), with the instant the
    // env was READ, so a write racing the roll still reads as pending. Null =
    // not since these columns existed; the view says "unknown", not "live".
    envChangedAt: timestamp("env_changed_at"),
    envAppliedAt: timestamp("env_applied_at"),

    // When set, this service is a member of a Docker Compose stack. It was
    // materialized from the stack's compose file and is owned by it. Null for a
    // standalone service. Drives graph grouping (services sharing a stackId
    // render inside the stack's group) and stack teardown. We clear it + delete
    // the rows explicitly on stack delete, so SET NULL keeps the FK safe without
    // surprise-cascading the parent resource rows.
    stackId: text("stack_id")
      .$type<ResourceId>()
      .references(() => composeResource.resourceId, { onDelete: "set null" }),

    // The compose file's service KEY this child was materialized from
    // (`db`, `server`), stable across resource-name fallbacks and hostname
    // renames. Addressing key for stack-scoped env refs
    // (`${{stack.db.HOST}}` / `${{autumn.db.HOST}}`). Null for standalone
    // services and for pre-column children until their stack redeploys.
    composeService: text("compose_service"),

    forceUpdateCounter: integer("force_update_counter").notNull().default(0),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    // NO unique index on `serviceName`, and none on (networkName,
    // internalHostname). Both used to exist and both were WRONG, in the same
    // way: they asserted global uniqueness of a value this design intends to be
    // SHARED across environments.
    //
    // `serviceName` (`od-<project>-<name>`) and `internalHostname`
    // (`<name>`) are stored as the BASE identity. The environment/preview
    // suffix is applied at READ time by `runtimeServiceName` (service/spec.ts,
    // deployments-list.ts, git/preview-routes.ts, git/preview-teardown.ts), so
    // two rows deliberately holding the same base string deploy as
    // `od-<project>-api` and `od-<project>-api-staging`. A unique index on the
    // base therefore rejected a staging service purely for existing beside
    // production's — and it could never be fixed by scoping the stored name the
    // way the database path does (od-jwx/#274), because that would double-suffix
    // to `api-staging-staging`.
    //
    // Nothing is lost by their absence. Both were pure functions of
    // (projectSlug, resourceName), which `resource_project_name_base_unique` /
    // `_env_unique` / `_preview_unique` already constrain at exactly the right
    // scope — the one that can actually see `resource.environment_id`. No query
    // keys on either column, so neither backed a lookup. See od-4osd.
    index("service_resource_stack_id_idx").on(table.stackId),
    // Push routing: a webhook for (repo, branch) fans out to the services bound
    // to that pair. Replaces the old project-by-(gitRepoId, productionBranch)
    // lookup. See git/handle-push.ts.
    index("service_resource_git_repo_branch_idx").on(table.gitRepoId, table.branch),
    // Non-unique, but still the lookup the DNS alias is resolved by.
    index("service_resource_network_hostname_idx").on(table.networkName, table.internalHostname),
    // Stays unique, and is the one that genuinely is: a public domain resolves
    // to exactly one service globally. Scoped domains differ by construction
    // (`previewHostLabel` puts the environment in the host label), so this
    // never fires across environments.
    uniqueIndex("service_resource_public_domain_unique").on(table.publicDomain),
  ],
);

// ── Compose stack ───────────────────────────────────────────────────────
// A `type: compose` resource. One compose file → one swarm "stack" (N services
// on the project overlay network, all labelled `otterdeploy.stack=<resourceId>`
// so they list/remove as a unit). The file is the source of truth; `services`
// is a derived parse summary for the UI, refreshed on save/deploy. See
// docs/designs/compose.md.
export const composeSourceEnum = pgEnum("compose_source", ["inline", "git"]);

export const composeResource = pgTable(
  "compose_resource",
  {
    resourceId: text("resource_id")
      .primaryKey()
      .$type<ResourceId>()
      .references(() => resource.id, { onDelete: "cascade" }),
    source: composeSourceEnum("source").notNull().default("inline"),
    // inline source: the raw compose YAML pasted by the user. For a single-file
    // stack this is the whole thing; for a multi-file stack it mirrors the
    // designated compose file in `files` (kept in sync so every existing reader
    // (parse/deploy) keeps working unchanged).
    composeContent: text("compose_content"),
    // inline multi-file stack: the compose file PLUS supporting files (Dockerfiles
    // + build contexts, env_file targets, bind-mounted scripts). Materialized to
    // disk at deploy/build so relative references resolve. Empty for single-file
    // or git stacks; `composePath` names which entry is the compose file.
    files: jsonb("files").$type<ComposeFile[]>().notNull().default([]),
    // git source: repo + path to the compose file (default ./compose.yml).
    // gitRepoId binds a connected repo (like service_resource) so private repos
    // clone with the GitHub App installation token; gitRepoUrl is the resolved
    // clone URL (also the sole source for legacy public-URL stacks with no
    // binding). A soft reference to git_repo.id (not an FK: mirrors services).
    gitRepoId: text("git_repo_id").$type<GitRepoId>(),
    gitRepoUrl: text("git_repo_url"),
    gitRef: text("git_ref"),
    sourceSubdir: text("source_subdir"),
    composePath: text("compose_path"),
    // Swarm stack namespace: unique, derived `<projectSlug>-<resourceSlug>`.
    stackName: text("stack_name").notNull(),
    // Derived parse summary (service name, image, hasBuild, ports) for the UI.
    // NOT authoritative, recomputed from the file on every save/deploy.
    services: jsonb("services").$type<ComposeServiceSummary[]>().notNull().default([]),
    // Built image tags for `build:` services (service name → image ref), written
    // by the build worker. Image-only services aren't listed. See compose.md.
    builtImages: jsonb("built_images").$type<Record<string, string>>().notNull().default({}),
    // Which `service:port` are fronted by a public domain.
    exposed: jsonb("exposed").$type<ComposeExposed[]>().notNull().default([]),
    // Brand mark for the graph node: an SvglLogo search string (e.g. "Ghost"),
    // carried over from the template the stack was deployed from. Null for
    // hand-authored stacks, which fall back to the generic compose icon.
    logoBrand: text("logo_brand"),
    // An installation administrator's explicit grant of the host's
    // Docker socket to THIS stack. Null (every stack, by default) = a
    // `/var/run/docker.sock` bind in the file is dropped. The socket is root on
    // the host and every tenant on it, so nothing a tenant controls (the
    // compose file, the create form, a manifest) sets these: only
    // `compose.setDockerSocketGrant`, install-admin gated and audited. `By` is
    // the granting user's id, kept as text so deleting that user never
    // silently revokes or orphans the decision it recorded.
    dockerSocketGrantedAt: timestamp("docker_socket_granted_at"),
    dockerSocketGrantedBy: text("docker_socket_granted_by"),
    // The Linux capabilities beyond Docker's own set that an installation
    // administrator allowed THIS stack, by name (`cap_add`). Written the same
    // way as the socket grant, by `compose.setCapabilityGrant` alone.
    grantedCapabilities: text("granted_capabilities")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    capabilitiesGrantedBy: text("capabilities_granted_by"),
    forceUpdateCounter: integer("force_update_counter").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [uniqueIndex("compose_resource_stack_name_unique").on(table.stackName)],
);

// Deployment: one logical "push" of a resource to swarm. Each create /
// redeploy / env-change inserts a new deployment row and tags the swarm
// spec with `otterdeploy.deployment.id=<id>` so the tasks docker schedules
// inherit the link via Spec.ContainerSpec.Labels. The Deployments tab in
// the UI lists these rows and expands each to show its underlying tasks.
// `cancelled` is deliberately its own terminal rather than a flavour of
// `failed`: an operator stopping a build and a build breaking are different
// events, and collapsing them makes deployment history unreadable (every
// abandoned build reads as a red failure you have to open to understand). It
// also gives the builder a way to tell "the helper died" from "a human stopped
// this", which is what suppresses the retry in apps/builder/src/handler.ts.
export const deploymentStatusEnum = pgEnum("deployment_status", [
  "pending",
  "building",
  "running",
  "failed",
  "cancelled",
  "superseded",
  "removed",
]);

export const deploymentReasonEnum = pgEnum("deployment_reason", [
  "create",
  "redeploy",
  "env-change",
  "image-change",
  "restart",
  "git-push",
  "rollback",
]);

export const deployment = pgTable(
  "deployment",
  {
    id: text("id")
      .primaryKey()
      .$type<DeploymentId>()
      .$defaultFn(() => createId(ID_PREFIX.deployment)),
    resourceId: text("resource_id")
      .notNull()
      .$type<ResourceId>()
      .references(() => resource.id, { onDelete: "cascade" }),
    // Preview scoping. NULL = a normal (base) deployment; set = this row
    // deploys the resource INTO that PR preview (distinct container name,
    // never touches the base serviceResource.image).
    previewId: text("preview_id").$type<PreviewId>(),
    // Image the deployment was launched with. Captured at insert time so
    // history survives a platform image-pin change.
    image: text("image").notNull(),
    reason: deploymentReasonEnum("reason").notNull().default("create"),
    status: deploymentStatusEnum("status").notNull().default("pending"),
    // Full configuration snapshot of the resource at deploy time. The
    // shape mirrors the resource's own columns (env, ports, healthcheck,
    // command, mounts, resources, etc.). Enough to reproduce the deploy
    // by re-applying it. "Rollback to deployment N" means: load this
    // snapshot, write its fields back onto the resource row, then run a
    // normal redeploy. The schema is intentionally untyped at the DB
    // layer (resources differ between database/service kinds) and
    // validated at the application boundary instead.
    snapshot: jsonb("snapshot").$type<JsonObject>().notNull().default({}),
    // Git provenance, populated when the deployment was triggered by a
    // push (reason="git-push") or built from a repo. Nullable for
    // image-only / database deployments.
    gitSha: text("git_sha"),
    gitRef: text("git_ref"),
    gitCommitMessage: text("git_commit_message"),
    gitCommitAuthor: text("git_commit_author"),
    // Avatar URL of the GitHub user who pushed (webhook `sender.avatar_url`).
    // Shown on the deployment card so a git-push deploy carries the author's
    // face, not just their name. Null for CLI/image/database deploys.
    gitCommitAuthorAvatar: text("git_commit_author_avatar"),
    // Content hash (sha256, hex) of an uploaded source tarball: the
    // source: "upload" analog of gitSha, giving CLI/local deploys a stable
    // content identifier where there's no commit. Null for git / image-only
    // deployments (they carry gitSha or nothing).
    sourceSha: text("source_sha"),
    // The person who asked for this deployment (clicked Deploy, applied the
    // manifest), when one did. Separate from gitCommitAuthor on purpose: the
    // commit's author wrote the code, often long before and often a bot; the
    // trigger is who shipped it now. Null for deploys nobody asked for by hand
    // (a git push, an API key, a recovery). Set null when the user is deleted:
    // the history outlives the account.
    triggeredByUserId: text("triggered_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    // Per-deploy cache bypass ("Redeploy without cache"). A property of THIS
    // build, not of the service, so it lives on the deployment rather than in
    // buildConfig: the operator wants one clean rebuild, not a permanently
    // slower service. Drops BuildKit's --cache-from (keeps --cache-to, so the
    // run still repopulates), adds --no-cache, and sets TURBO_FORCE=1 so
    // turbo re-runs its tasks instead of restoring cached outputs.
    noCache: boolean("no_cache").notNull().default(false),
    // Populated when the deployment finalizes (terminal status reached).
    errorMessage: text("error_message"),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("deployment_resource_id_idx").on(table.resourceId),
    index("deployment_resource_created_idx").on(table.resourceId, table.createdAt),
    index("deployment_preview_id_idx").on(table.previewId),
    // Status-only lookups, which run on a timer rather than on a request and
    // so never carry a resource id to narrow by: the service-down watch asks
    // for every `running` deployment install-wide once a minute, and the same
    // tick asks for every `pending`/`building` one. Without this both are a
    // sequential scan of a table that only grows — every deploy of every
    // resource forever, the overwhelming majority of it `superseded`.
    // See system-health/down-watch.ts (listExpected / listMidDeploy).
    index("deployment_status_idx").on(table.status),
  ],
);

/**
 * The hook commands one deployment ran, and how each ended (shared
 * deployment-release.ts). Written before a command starts and after it ends,
 * so a builder that dies in between leaves "started, outcome unknown" behind
 * instead of nothing. Only deployments whose service has hooks have a row.
 */
export const deploymentRelease = pgTable(
  "deployment_release",
  {
    deploymentId: text("deployment_id")
      .primaryKey()
      .$type<DeploymentId>()
      .references(() => deployment.id, { onDelete: "cascade" }),
    /** Hooks of one project run one at a time: its services often share a database. */
    projectId: text("project_id")
      .notNull()
      .$type<ProjectId>()
      .references(() => project.id, { onDelete: "cascade" }),
    state: text("state").$type<ReleaseState>().notNull(),
    failedPhase: text("failed_phase").$type<ReleasePhase>(),
    steps: jsonb("steps").$type<ReleaseStep[]>().notNull().default([]),
    errorMessage: text("error_message"),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    acknowledgedBy: text("acknowledged_by"),
    recoveryNote: text("recovery_note"),
  },
  (table) => [index("deployment_release_project_idx").on(table.projectId)],
);

export const servicePortProtocolEnum = pgEnum("service_port_protocol", ["tcp", "udp"]);
export const serviceAppProtocolEnum = pgEnum("service_app_protocol", ["http", "tcp"]);

// Mount type discriminator.
//   - volume: named docker volume managed by swarm. Source = volume name.
//   - bind:   bind-mount a path on the host into the container. Source = host path.
//   - file:   like bind, but the file's content is stored IN THIS TABLE and
//             materialized to disk under PLATFORM.files.root/<service>/<target>
//             at deploy time. Lets users author small config files (nginx.conf,
//             init.sql, etc.) from the UI without ssh'ing to a node.
export const serviceMountTypeEnum = pgEnum("service_mount_type", ["volume", "bind", "file"]);

export const serviceMount = pgTable(
  "service_mount",
  {
    id: text("id")
      .primaryKey()
      .$type<ServiceMountId>()
      .$defaultFn(() => createId(ID_PREFIX.serviceMount)),
    serviceResourceId: text("service_resource_id")
      .notNull()
      .$type<ResourceId>()
      .references(() => serviceResource.resourceId, { onDelete: "cascade" }),
    type: serviceMountTypeEnum("type").notNull(),
    /** Path inside the container where the mount appears. Always set. */
    target: text("target").notNull(),
    /**
     * For type=volume → the docker volume name.
     * For type=bind   → the absolute host path being bind-mounted.
     * For type=file   → the relative path under <PLATFORM.files.root>/<service>/
     *                   where `content` is materialized; the bind target points at
     *                   that materialized file. May be left null for type=file.
     *                   The spec builder will default it to the target's basename.
     */
    source: text("source"),
    /**
     * File contents for type=file. Stored as text (utf-8). Binary blobs aren't
     * supported here: use type=bind to a pre-staged file for those.
     */
    content: text("content"),
    readOnly: boolean("read_only").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("service_mount_target_unique").on(table.serviceResourceId, table.target),
    index("service_mount_service_resource_id_idx").on(table.serviceResourceId),
  ],
);

export const servicePort = pgTable(
  "service_port",
  {
    id: text("id")
      .primaryKey()
      .$type<ServicePortId>()
      .$defaultFn(() => createId(ID_PREFIX.servicePort)),
    serviceResourceId: text("service_resource_id")
      .notNull()
      .$type<ResourceId>()
      .references(() => serviceResource.resourceId, { onDelete: "cascade" }),
    containerPort: integer("container_port").notNull(),
    protocol: servicePortProtocolEnum("protocol").notNull().default("tcp"),
    appProtocol: serviceAppProtocolEnum("app_protocol").notNull().default("http"),
    isPrimary: boolean("is_primary").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("service_port_unique").on(
      table.serviceResourceId,
      table.containerPort,
      table.protocol,
    ),
    index("service_port_service_resource_id_idx").on(table.serviceResourceId),
  ],
);

// Per-service env vars, scoped to an environment. Service-only values that
// shouldn't (or can't) be promoted to the project-shared layer.
//
// Resolution order at deploy time:
//   1. projectEnvSubscription -> projectEnvVar (inherited shared values)
//   2. serviceEnvVar matching (serviceResourceId, environmentId) overlay
//   3. ${{Resource.VAR}} template expansion on values
/**
 * Who wrote an env row. See `serviceEnvVar.source`.
 *
 * `cli` and `ui` both mean "a human set this"; they are kept apart because
 * where a surprising value came from is worth being able to answer. `unknown`
 * is every row written before the column existed.
 */
export const envVarSourceEnum = pgEnum("env_var_source", ["manifest", "cli", "ui", "unknown"]);

export const serviceEnvVar = pgTable(
  "service_env_var",
  {
    id: text("id")
      .primaryKey()
      .$type<ServiceEnvVarId>()
      .$defaultFn(() => createId(ID_PREFIX.serviceEnvVar)),
    serviceResourceId: text("service_resource_id")
      .notNull()
      .$type<ResourceId>()
      .references(() => serviceResource.resourceId, { onDelete: "cascade" }),
    // Per-environment scoping. Same (service, key) can carry different values
    // across production / staging / ad-hoc envs.
    //
    // NULLABLE in v1: existing rows pre-date the env model, and the service
    // router's setEnv / bulkSet handlers don't yet thread an envId through.
    // Step 7 of the secrets rework backfills + tightens this to NOT NULL.
    environmentId: text("environment_id")
      .$type<EnvId>()
      .references(() => environment.id, { onDelete: "cascade" }),
    // Per-PR-preview override. NULL = a base row (every existing surface);
    // set = this key/value applies ONLY when resolving inside that preview.
    // Cascade: overrides die with the preview row. Kept across close/reopen
    // of the same PR (the preview row is upserted, not recreated).
    previewId: text("preview_id")
      .$type<PreviewId>()
      .references(() => preview.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    // Encrypted at rest (od-3pp7): every write stores a v2 "env-vars"
    // ciphertext envelope (packages/api/src/lib/env-crypto.ts); reads
    // decrypt-or-passthrough so pre-backfill plaintext rows keep working
    // until scripts/encrypt-env-vars.ts re-encrypts them.
    value: text("value").notNull(),
    // Drives masking in the UI only; storage is encrypted either way.
    isSecret: boolean("is_secret").notNull().default(false),
    // Write-only secret (Railway-style "sealed" variable). When true,
    // `value` holds a v2 ciphertext envelope (domain "env-vars", see
    // packages/api/src/lib/crypto.ts), never plaintext. Sticky one-way flag:
    // once sealed, a row can be REPLACED or DELETED but never unsealed back
    // to a readable value: see upsertServiceEnvVar. The resolver
    // (packages/api/src/lib/variables/resolver.ts) is the only reader
    // allowed to decrypt it, and only at deploy/injection time; every
    // list/read surface must mask it before it reaches the API/UI.
    sealed: boolean("sealed").notNull().default(false),
    // WHO owns this row (od-y64.8). The manifest diff prunes keys the file no
    // longer declares, which is right for rows the manifest wrote and data loss
    // for rows a human set with `env set` — the diff could not tell them apart,
    // so a deploy quietly staged "delete env X" for every imperative secret.
    //
    // 'unknown' is the default because that is the honest description of a row
    // written before this column, and because the two mistakes are not
    // symmetric: treating a manifest row as live leaves a stale key until the
    // next apply restamps it, while treating a live row as manifest DESTROYS a
    // secret. Only 'manifest' is prunable; everything else is the operator's.
    source: envVarSourceEnum("source").notNull().default("unknown"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    // Base rows are unique per (service, key); preview overrides reuse the
    // base key but are uniqued per (service, preview, key) instead. The
    // same partial-unique split the resource table uses.
    uniqueIndex("service_env_var_unique")
      .on(table.serviceResourceId, table.key)
      .where(sql`preview_id is null`),
    uniqueIndex("service_env_var_preview_unique")
      .on(table.serviceResourceId, table.previewId, table.key)
      .where(sql`preview_id is not null`),
    index("service_env_var_service_resource_id_idx").on(table.serviceResourceId),
    index("service_env_var_environment_id_idx").on(table.environmentId),
    index("service_env_var_preview_id_idx").on(table.previewId),
  ],
);

// Project-scoped shared env var. One row per (projectId, environmentId, key).
// Services receive these values only when they explicitly subscribe via
// projectEnvSubscription, sharing is opt-in per service.
export const projectEnvVar = pgTable(
  "project_env_var",
  {
    id: text("id")
      .primaryKey()
      .$type<ProjectEnvVarId>()
      .$defaultFn(() => createId(ID_PREFIX.projectEnvVar)),
    projectId: text("project_id")
      .notNull()
      .$type<ProjectId>()
      .references(() => project.id, { onDelete: "cascade" }),
    environmentId: text("environment_id")
      .notNull()
      .$type<EnvId>()
      .references(() => environment.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    // Encrypted at rest (od-3pp7): see the matching column on
    // `serviceEnvVar` for the storage/read contract.
    value: text("value").notNull(),
    isSecret: boolean("is_secret").notNull().default(true),
    // Write-only secret (Railway-style "sealed" variable). See the matching
    // column on `serviceEnvVar` for the full contract (sticky one-way,
    // ciphertext-in-`value`, decrypt only at deploy/injection time).
    sealed: boolean("sealed").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("project_env_var_unique").on(table.projectId, table.environmentId, table.key),
    index("project_env_var_project_id_idx").on(table.projectId),
    index("project_env_var_environment_id_idx").on(table.environmentId),
    index("project_env_var_key_idx").on(table.projectId, table.key),
  ],
);

// A compose stack's OWN variables: the values its file's `${VAR}` refs (and
// any supporting file marked `interpolate`) resolve against.
//
// Before this table a stack had no scope of its own, so every stack's `${VAR}`
// values landed in `projectEnvVar`, one flat bag per (project, environment)
// that every other stack ALSO interpolates against. Template variable names
// are generic (`POSTGRES_PASSWORD`, `JWT_SECRET`, `SECRET_KEY`), so installing
// one template rotated a credential another stack was running on.
//
// Resolution for a stack's `${VAR}` (routers/compose/deploy.ts):
//   1. this table, for the stack being deployed
//   2. the (project, stack's environment) bag in `projectEnvVar`
//   3. the file's own `${VAR:-default}`
// A child service's own `serviceEnvVar` rows sit above all three: they follow
// the interpolated file until the operator changes them (`composeChildEnv`).
//
// Keyed by the stack resource, which already belongs to exactly one
// environment, so there is no environment column to drift from it. Cascades
// with the stack: a deleted stack's variables go with it.
export const stackEnvVar = pgTable(
  "stack_env_var",
  {
    id: text("id")
      .primaryKey()
      .$type<StackEnvVarId>()
      .$defaultFn(() => createId(ID_PREFIX.stackEnvVar)),
    stackResourceId: text("stack_resource_id")
      .notNull()
      .$type<ResourceId>()
      .references(() => composeResource.resourceId, { onDelete: "cascade" }),
    key: text("key").notNull(),
    // Encrypted at rest: see the matching column on `serviceEnvVar`.
    value: text("value").notNull(),
    isSecret: boolean("is_secret").notNull().default(true),
    // Write-only secret; same sticky one-way contract as `serviceEnvVar.sealed`.
    sealed: boolean("sealed").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("stack_env_var_unique").on(table.stackResourceId, table.key),
    index("stack_env_var_stack_resource_id_idx").on(table.stackResourceId),
  ],
);

/**
 * What a compose file last gave one of its services as environment, as an
 * encrypted JSON object. A row in `serviceEnvVar` that still has this value was
 * never touched by the operator and follows the file; any other is theirs. A
 * key in here without a row is one the operator deleted. No row at all: the
 * service was created before this was recorded.
 */
export const composeChildEnv = pgTable("compose_child_env", {
  serviceResourceId: text("service_resource_id")
    .primaryKey()
    .$type<ResourceId>()
    .references(() => serviceResource.resourceId, { onDelete: "cascade" }),
  // Encrypted at rest: see the matching column on `serviceEnvVar`.
  fileEnv: text("file_env").notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

// Explicit subscription: this service receives this project key at runtime.
// Without a row, the service does NOT get the value. Even if it exists at
// the project level. Keyed by `projectEnvKey` (not the row id) so renaming a
// project var key requires explicit re-subscription, surfacing the breakage.
export const projectEnvSubscription = pgTable(
  "project_env_subscription",
  {
    id: text("id")
      .primaryKey()
      .$type<ProjectEnvSubscriptionId>()
      .$defaultFn(() => createId(ID_PREFIX.projectEnvSubscription)),
    serviceResourceId: text("service_resource_id")
      .notNull()
      .$type<ResourceId>()
      .references(() => serviceResource.resourceId, { onDelete: "cascade" }),
    projectEnvKey: text("project_env_key").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("project_env_subscription_unique").on(table.serviceResourceId, table.projectEnvKey),
    index("project_env_subscription_service_resource_id_idx").on(table.serviceResourceId),
    index("project_env_subscription_key_idx").on(table.projectEnvKey),
  ],
);
