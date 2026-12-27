/**
 * Branded, prefixed ID generation for otterdeploy entities.
 *
 * Every table uses a human-readable prefix so you can identify the entity
 * type from the ID alone (e.g. "project_clx1abc...", "resource_clx2def...").
 *
 * Usage:
 *   import { createId, ID_PREFIX, type ProjectId } from "@otterdeploy/shared/id";
 *   const id = createId("project");        // "project_clx1abc2def3ghi"
 *   const id = createId(ID_PREFIX.project); // same, but autocompleted
 *
 * Prefer the named brand aliases (`ProjectId`, `ResourceId`, …) over the
 * verbose generic form (`Id<typeof ID_PREFIX.project>`) at callsites.
 */

import { createId as cuid } from "@paralleldrive/cuid2";
import * as z from "zod";

// ---------------------------------------------------------------------------
// Prefix registry: add new prefixes here as tables are created
// ---------------------------------------------------------------------------

export const ID_PREFIX = {
  // auth
  user: "usr",
  session: "sess",
  account: "acct",
  verification: "vrf",
  // organizations
  organization: "org",
  member: "mbr",
  invitation: "inv",
  // api keys (better-auth apiKey plugin, table name is `apikey`)
  apiKey: "ak",
  project: "prj",
  resource: "res",
  deployment: "dep",
  servicePort: "port",
  serviceMount: "mnt",
  serviceEnvVar: "senv",
  projectEnvVar: "penv",
  stackEnvVar: "stenv",
  projectEnvSubscription: "psub",
  environment: "env",
  preview: "prev",
  proxyRoute: "rt",
  deploymentGuest: "gst",
  server: "srv",
  nodeEnrollment: "enr",
  // workspace: "workspace",
  workspace: "wksp",
  // git source connections
  gitProvider: "gitp",
  gitInstallation: "giti",
  gitRepo: "gitr",
  // build pipeline
  containerRegistry: "reg",
  deploymentLog: "dlog",
  // backups
  backup: "bak",
  backupSchedule: "bsch",
  backupDestination: "bdst",
  backupLog: "blog",
  backupVerification: "bver",
  backupRestore: "brst",
  // external database connections the data workbench can browse
  dataConnection: "dconn",
  // audit trail
  auditLog: "aud",
  // in-app notifications
  notification: "ntf",
  // notification channels (routing config + delivery log)
  notificationChannel: "ntfc",
  notificationSubscription: "ntfs",
  notificationDelivery: "ntfd",
  // firewall, managed IP blocklists synced into CrowdSec
  blocklist: "blk",
  // firewall, a CrowdSec decision recorded so it outlives its own TTL
  firewallDecision: "fwd",
  // SSH keys: org-scoped keypairs for Git auth + node management
  sshKey: "ssh",
  // TLS: operator-uploaded custom certificates + trusted CA inventory
  customCertificate: "cert",
  trustedCa: "ca",
  // ephemeral database credentials: short-lived, auto-disposed DB roles
  databaseEphemeralCredential: "dbeph",
  // webhooks: outbound event subscriptions + delivery log + inbound trigger
  // endpoints
  webhook: "wh",
  webhookDelivery: "whd",
  inboundEndpoint: "inhk",
  // orphaned remote resources awaiting GC (teardown couldn't reach the daemon)
  orphanedResource: "orph",
  // private networking: the org's connected VPN/mesh account (NetBird,
  // Tailscale). One row per org. Design: docs/designs/vpn-mesh.md
  meshNetwork: "mesh",
  // external secret managers: org-scoped provider connections whose secrets
  // are referenced from env vars as `${{vault.<provider>.<ref>}}`
  vaultProvider: "vlt",
  // web analytics (tracker plane): docs/designs/web-analytics.md. One site per
  // project; sessions are high-volume rows keyed by the same prefix scheme so
  // a session id is recognisable in logs.
  analyticsSite: "asite",
  analyticsSession: "ases",
  analyticsEventDefinition: "aevd",
  analyticsFunnel: "afun",
  onboarding: "onb",
  // monitoring control plane: checks,
  // status pages with their components/domains/subscribers, incidents with an
  // append-only update timeline, maintenance windows. `probeObservation` is
  // reserved for the otterd probe runtime's results so an incident can name the
  // observation that opened it before that runtime exists.
  healthCheck: "chk",
  probeObservation: "obs",
  statusPage: "stp",
  statusPageComponent: "spc",
  statusPageDomain: "spd",
  statusPageSubscriber: "sps",
  incident: "inc",
  incidentUpdate: "incu",
  maintenanceWindow: "mtw",
} as const;

export type IdPrefix = (typeof ID_PREFIX)[keyof typeof ID_PREFIX];

/**
 * The prefix each entity used BEFORE they were shortened, for the entities
 * that changed.
 *
 * The database rows were rewritten in place by
 * `packages/db/scripts/shorten-id-prefixes.sql`. This table remains because
 * plenty of long-form IDs live where that migration could not reach:
 *
 *  - Docker labels (`otterdeploy.resource.id`), fixed at container creation and
 *    only replaced when the container is recreated.
 *  - IDs inside stored JSON. Deployment snapshots, audit payloads, manifests.
 *  - Bookmarked URLs and already-open browser tabs.
 *
 * `zId` translates those to the current spelling via `canonicalId` on the way
 * in, so callers downstream only ever see the short form.
 *
 * `createId` only ever mints the SHORT form. An entity absent from this map
 * never changed prefix.
 */
export const LEGACY_ID_PREFIX = {
  account: "account",
  apiKey: "apikey",
  auditLog: "audit",
  backupDestination: "bakdest",
  backupSchedule: "baksched",
  blocklist: "blocklist",
  containerRegistry: "regcred",
  deployment: "deployment",
  deploymentGuest: "guest",
  gitInstallation: "gitinst",
  gitProvider: "gitprov",
  gitRepo: "gitrepo",
  invitation: "invite",
  member: "member",
  nodeEnrollment: "enroll",
  notification: "notif",
  notificationChannel: "notifchan",
  notificationDelivery: "notifdlv",
  notificationSubscription: "notifsub",
  orphanedResource: "orphres",
  project: "project",
  proxyRoute: "proxy_route",
  resource: "resource",
  server: "server",
  session: "session",
  sshKey: "sshkey",
  user: "user",
  verification: "verification",
  webhookDelivery: "whdlv",
} as const satisfies Partial<Record<keyof typeof ID_PREFIX, string>>;

/**
 * `LEGACY_ID_PREFIX`, readable by plain string key. The object literal type
 * carries an implicit index signature, so this is a plain widening assignment,
 * not an assertion.
 */
const LEGACY_BY_KEY: Record<string, string | undefined> = LEGACY_ID_PREFIX;

/** Old spelling for a current prefix, when it had one. */
function legacyFor(prefix: string): string | null {
  for (const [key, current] of Object.entries(ID_PREFIX)) {
    if (current !== prefix) continue;
    return LEGACY_BY_KEY[key] ?? null;
  }
  return null;
}

/**
 * Branded string ID with a known prefix.
 *
 * Uses a plain property-name brand (`__brand`) rather than a `unique symbol`.
 * A unique-symbol brand trips TS4023/TS4058 ("cannot be named '__brand'") the
 * moment a consumer emits a type that references `Id<P>` (e.g. an oRPC
 * router's inferred output). The emitted declaration has to name a symbol it
 * isn't allowed to see, so the branded input/output types stop lining up and
 * callers are forced to launder plain strings through `as never`. A plain
 * property name is always nameable across module boundaries, so it survives
 * declaration emission. Same level of safety: a plain string can't satisfy
 * `Id<P>` without a cast.
 */
export type Id<P extends string = string> = string & {
  readonly __brand: P;
};

/**
 * Create a prefixed, collision-resistant unique ID using cuid2.
 *
 * Format: `{prefix}_{cuid2}`
 */
export function createId<P extends IdPrefix>(prefix: P): Id<P> {
  const id = `${prefix}_${cuid()}`;
  if (!hasPrefix(id, prefix)) {
    // Unreachable: the string was built from `prefix` one line up. The guard
    // exists so the brand comes from a real runtime check, not an assertion.
    throw new Error(`minted ID "${id}" does not carry prefix "${prefix}"`);
  }
  return id;
}

/**
 * Extract the prefix from a branded ID.
 *
 * @example
 *   idPrefix("project_clx1abc2def3ghi") // "project"
 */
export function idPrefix(id: string): string | null {
  const idx = id.indexOf("_");
  if (idx === -1) return null;
  return id.slice(0, idx);
}

/**
 * Check if an ID has a specific prefix.
 *
 * @example
 *   hasPrefix("project_clx1abc", "project") // true
 */
export function hasPrefix<P extends string>(id: string, prefix: P): id is Id<P> {
  if (id.startsWith(`${prefix}_`)) return true;
  // An ID minted before the prefixes were shortened is still that entity.
  const legacy = legacyFor(prefix);
  return legacy != null && id.startsWith(`${legacy}_`);
}

/**
 * Reverse of LEGACY_ID_PREFIX -- old spelling to current one, longest first.
 *
 * Longest first because one old prefix (`proxy_route`) contains an underscore,
 * so a plain split on the first `_` would read it as `proxy` and miss it. That
 * is the same trap that had `idPrefix("proxy_route_...")` returning `proxy`.
 */
const CURRENT_BY_KEY: Record<string, string | undefined> = ID_PREFIX;
const CURRENT_FOR_LEGACY: ReadonlyArray<readonly [string, string]> = Object.entries(
  LEGACY_ID_PREFIX,
)
  .flatMap(([key, old]) => {
    // Every LEGACY_ID_PREFIX key is an ID_PREFIX key (enforced by the
    // `satisfies` on the table), so the lookup never actually misses.
    const current = CURRENT_BY_KEY[key];
    return current === undefined ? [] : [[old, current] as const];
  })
  .sort(([a], [b]) => b.length - a.length);

/**
 * Rewrite an ID minted before the prefixes were shortened into its current
 * spelling. Anything already current, or carrying no prefix we know, is
 * returned untouched.
 *
 * Needed wherever an ID arrives from somewhere the migration could not reach.
 * Docker labels are the case that matters: `otterdeploy.resource.id` is stamped
 * when a container is created and is immutable thereafter, so every container
 * running from before the rename still reports the long form. The metrics
 * sampler keys rows on that label, so without this the samples land under an
 * ID no resource has and quietly vanish from that resource's charts.
 */
export function canonicalId(id: string): string {
  for (const [old, current] of CURRENT_FOR_LEGACY) {
    if (id.startsWith(`${old}_`)) return `${current}${id.slice(old.length)}`;
  }
  return id;
}

/** True when the string holds a C0 control character (NUL included) or DEL. */
function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Zod schema for a branded, prefixed ID.
 *
 * Validates at runtime that the string starts with the expected prefix
 * and outputs `Id<P>` (which extends `string`, so it works with Drizzle).
 *
 * @example
 *   z.object({ projectId: zId("prj") })
 */
export function zId<P extends IdPrefix>(
  prefix: P,
): z.ZodPipe<z.ZodString, z.ZodTransform<Id<P>, string>> {
  const legacy = legacyFor(prefix);
  // Accept the pre-shortening spelling too. See LEGACY_ID_PREFIX. Anchored and
  // built from a fixed table, never from user input, so there is nothing to
  // escape.
  const pattern = legacy ? `^(?:${prefix}|${legacy})_` : `^${prefix}_`;
  const expected = legacy ? `"${prefix}_" (or legacy "${legacy}_")` : `"${prefix}_"`;
  return (
    z
      .string()
      .regex(new RegExp(pattern), `ID must start with ${expected}`)
      // No id we mint carries a control character, and Postgres cannot store
      // a NUL at all: one that got past the prefix check reached the query and
      // came back as an untyped 500 from every procedure taking an id.
      // Refused here, it is the caller's 400. A refinement, not a
      // second .regex: a second pattern turns the JSON Schema into an allOf and
      // hides the `^<prefix>_` pattern that tools reading the contract use to
      // recognise an id field.
      .refine((s) => !hasControlCharacter(s), "ID must not contain control characters")
      // Rewrite to the current spelling here, at the edge, so nothing downstream
      // has to know the old one existed. Accepting a legacy ID without
      // translating it would only move the failure: it passes validation and then
      // matches no row, which is what a bookmarked URL or an already-open tab
      // sends after the prefixes were shortened.
      .transform((s) => {
        const canonical = canonicalId(s);
        if (!hasPrefix(canonical, prefix)) {
          // Unreachable: the regex above admits only `${prefix}_` or the
          // legacy spelling, and canonicalId rewrites legacy to current. The
          // guard brands the value from a runtime check instead of asserting.
          throw new Error(`ID "${s}" did not canonicalize to prefix "${prefix}"`);
        }
        return canonical;
      })
  );
}

/** Per-entity zId schema, keyed by `ID_PREFIX` name. */
type IdSchemaMap = {
  [K in keyof typeof ID_PREFIX]: ReturnType<typeof zId<(typeof ID_PREFIX)[K]>>;
};

/**
 * Branded-ID validators keyed by entity name: the ergonomic entry point for
 * branding an untrusted string at a boundary (route `validateSearch`/`params`,
 * a form field, a raw query param). `string` in, `Id<P>` out.
 *
 * @example
 *   // TanStack route: the param comes out already branded.
 *   validateSearch: z.object({ id: idSchema.project })   // → ProjectId
 */
export const idSchema: IdSchemaMap = {
  user: zId(ID_PREFIX.user),
  session: zId(ID_PREFIX.session),
  account: zId(ID_PREFIX.account),
  verification: zId(ID_PREFIX.verification),
  organization: zId(ID_PREFIX.organization),
  member: zId(ID_PREFIX.member),
  invitation: zId(ID_PREFIX.invitation),
  apiKey: zId(ID_PREFIX.apiKey),
  project: zId(ID_PREFIX.project),
  resource: zId(ID_PREFIX.resource),
  deployment: zId(ID_PREFIX.deployment),
  servicePort: zId(ID_PREFIX.servicePort),
  serviceMount: zId(ID_PREFIX.serviceMount),
  serviceEnvVar: zId(ID_PREFIX.serviceEnvVar),
  projectEnvVar: zId(ID_PREFIX.projectEnvVar),
  stackEnvVar: zId(ID_PREFIX.stackEnvVar),
  projectEnvSubscription: zId(ID_PREFIX.projectEnvSubscription),
  environment: zId(ID_PREFIX.environment),
  preview: zId(ID_PREFIX.preview),
  proxyRoute: zId(ID_PREFIX.proxyRoute),
  deploymentGuest: zId(ID_PREFIX.deploymentGuest),
  server: zId(ID_PREFIX.server),
  nodeEnrollment: zId(ID_PREFIX.nodeEnrollment),
  workspace: zId(ID_PREFIX.workspace),
  gitProvider: zId(ID_PREFIX.gitProvider),
  gitInstallation: zId(ID_PREFIX.gitInstallation),
  gitRepo: zId(ID_PREFIX.gitRepo),
  containerRegistry: zId(ID_PREFIX.containerRegistry),
  deploymentLog: zId(ID_PREFIX.deploymentLog),
  backup: zId(ID_PREFIX.backup),
  backupSchedule: zId(ID_PREFIX.backupSchedule),
  backupDestination: zId(ID_PREFIX.backupDestination),
  dataConnection: zId(ID_PREFIX.dataConnection),
  backupLog: zId(ID_PREFIX.backupLog),
  backupVerification: zId(ID_PREFIX.backupVerification),
  backupRestore: zId(ID_PREFIX.backupRestore),
  auditLog: zId(ID_PREFIX.auditLog),
  notification: zId(ID_PREFIX.notification),
  notificationChannel: zId(ID_PREFIX.notificationChannel),
  notificationSubscription: zId(ID_PREFIX.notificationSubscription),
  notificationDelivery: zId(ID_PREFIX.notificationDelivery),
  blocklist: zId(ID_PREFIX.blocklist),
  firewallDecision: zId(ID_PREFIX.firewallDecision),
  sshKey: zId(ID_PREFIX.sshKey),
  onboarding: zId(ID_PREFIX.onboarding),
  customCertificate: zId(ID_PREFIX.customCertificate),
  trustedCa: zId(ID_PREFIX.trustedCa),
  databaseEphemeralCredential: zId(ID_PREFIX.databaseEphemeralCredential),
  webhook: zId(ID_PREFIX.webhook),
  webhookDelivery: zId(ID_PREFIX.webhookDelivery),
  inboundEndpoint: zId(ID_PREFIX.inboundEndpoint),
  orphanedResource: zId(ID_PREFIX.orphanedResource),
  meshNetwork: zId(ID_PREFIX.meshNetwork),
  vaultProvider: zId(ID_PREFIX.vaultProvider),
  analyticsSite: zId(ID_PREFIX.analyticsSite),
  analyticsSession: zId(ID_PREFIX.analyticsSession),
  analyticsEventDefinition: zId(ID_PREFIX.analyticsEventDefinition),
  analyticsFunnel: zId(ID_PREFIX.analyticsFunnel),
  healthCheck: zId(ID_PREFIX.healthCheck),
  probeObservation: zId(ID_PREFIX.probeObservation),
  statusPage: zId(ID_PREFIX.statusPage),
  statusPageComponent: zId(ID_PREFIX.statusPageComponent),
  statusPageDomain: zId(ID_PREFIX.statusPageDomain),
  statusPageSubscriber: zId(ID_PREFIX.statusPageSubscriber),
  incident: zId(ID_PREFIX.incident),
  incidentUpdate: zId(ID_PREFIX.incidentUpdate),
  maintenanceWindow: zId(ID_PREFIX.maintenanceWindow),
};

/**
 * Branded id types keyed by entity name, derived from {@link idSchema}:
 * `BrandedIds["project"]` is exactly the output of `idSchema.project`. Handy
 * when you want the branded type without importing the per-entity alias.
 */
export type BrandedIds = {
  [K in keyof typeof ID_PREFIX]: z.infer<IdSchemaMap[K]>;
};

/**
 * Branded string slug. URL-safe identifier scoped to an entity kind
 * (e.g. `Slug<"project">` for project slugs, `Slug<"env">` for env slugs).
 *
 * Same plain-property-brand pattern as `Id<P>` so it survives .d.ts emit.
 */
export type Slug<P extends string = string> = string & { readonly __slug: P };

/**
 * Zod validator that normalizes any string into a slug (lowercase, trimmed,
 * dashes only) and brands it for the given entity kind. The runtime check is
 * `.slugify().min(2).max(48)`: the brand is compile-time only.
 *
 * @example
 *   z.object({ slug: zSlug("project") })
 */
/**
 * The exact shape zod's `.slugify()` emits: lowercase `[a-z0-9]` runs joined
 * by single dashes, no leading/trailing dash. Checking it at runtime is what
 * lets the brand be applied by narrowing instead of an assertion.
 */
function isSlug<P extends string>(value: string): value is Slug<P> {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

export function zSlug<P extends string>(brand: P) {
  // The `brand` arg is type-only at runtime, it just narrows the resulting
  // Slug<P> generic so TS distinguishes Slug<"project"> from Slug<"env">.
  void brand;
  return z
    .string()
    .slugify()
    .min(2)
    .max(48)
    .transform((s) => {
      if (!isSlug<P>(s)) {
        // Unreachable: `.slugify()` above already normalized `s` into exactly
        // the shape isSlug checks.
        throw new Error(`value "${s}" is not a normalized slug`);
      }
      return s;
    });
}

// ---------------------------------------------------------------------------
// Named brand aliases (`ProjectId`, `ResourceId`, `ProjectSlug`, …) live in
// ./id-brands and are re-exported here, so every existing
// `import { ProjectId } from "@otterdeploy/shared/id"` keeps working. The
// split keeps this module under the line cap; the alias file is type-only.
// ---------------------------------------------------------------------------

export type * from "./id-brands";
