import type { BuildConfig } from "@otterdeploy/shared/build-config";

import { BUILD_RUNNERS, DOCKERFILE_CONTEXT_MODES } from "@otterdeploy/shared/build-config";
/**
 * Declarative manifest: JSON-native source of truth for a project's
 * resources. Lives in `project.manifest` (jsonb) and on disk as
 * `otterdeploy.json`. The CLI sends/receives this shape directly via the
 * `manifest.*` oRPC contract.
 *
 * Differences from `../schema.ts` (compose-shaped `StackFile`):
 *   - JSON-first; no docker-compose vocabulary.
 *   - Services and databases live in named maps, not arrays.
 *   - Discriminated unions: service `source` (image|git), database `engine`.
 *   - Environment overrides ride a top-level `environments.<name>` block
 *     and merge deeply onto the base; the compose `StackFile` carries one
 *     rendered environment at a time.
 *
 * Compose YAML is still produced (as a one-way output of the renderer)
 * for docker-stack escape hatch + local-dev use cases.
 */
import { ID_PREFIX, zSlug } from "@otterdeploy/shared/id";
import { parseRepoRef } from "@otterdeploy/shared/repo-ref";
import * as z from "zod";

import { networkFields } from "./network";
import { parseRefs, ManifestRefError } from "./refs";

export const MANIFEST_SCHEMA_VERSION = 1;

// ── Shared primitives ──────────────────────────────────────────────────

/**
 * Env values are plain strings. Refs (`${secret}`, `${database:…}`,
 * `${service:…}`) are valid contents. Validated up-front so a typo in the
 * grammar fails fast at manifest validation, not at deploy time.
 */
const envValue = z.string().superRefine((value, ctx) => {
  try {
    parseRefs(value);
  } catch (error) {
    if (error instanceof ManifestRefError) {
      ctx.addIssue({ code: "custom", message: error.message });
    } else {
      throw error;
    }
  }
});

const envMap = z.record(
  z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "env key must be UPPER_SNAKE"),
  envValue,
);

/**
 * Upper bounds. None of these is a policy on what a host can afford; each is
 * the line past which the value is certainly a mistake (bytes typed as
 * megabytes, seconds typed as milliseconds), which otherwise parses cleanly
 * and fails later against docker, somewhere that cannot name the field.
 * Generous on purpose. numeric-bounds.test.ts walks the schema so a new
 * numeric field without one fails CI.
 */
/** The TCP/UDP port space. */
const PORT_MAX = 65_535;
/** An hour. A healthcheck or restart timing past this is a unit mistake. */
const MAX_DURATION_MS = 3_600_000;
const MAX_CPUS = 1024;
/** 4 TiB in MB: past any single container, and where a bytes-vs-MB mix-up lands. */
const MAX_MEMORY_MB = 4_194_304;
/** The Linux `pid_max` ceiling on 64-bit. */
const MAX_PIDS = 4_194_304;
const MAX_REPLICAS = 10_000;
const MAX_HEALTHCHECK_RETRIES = 100;
const MAX_RESTART_ATTEMPTS = 1_000_000;

const portSchema = z.object({
  container: z.number().int().positive().max(PORT_MAX),
  protocol: z.enum(["tcp", "udp"]).optional(),
  appProtocol: z.enum(["http", "tcp"]).optional(),
  primary: z.boolean().optional(),
  // Optional name; needed for `${service:foo.port.<name>}` references.
  name: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/)
    .optional(),
});

/**
 * Exec form, or a shell line we wrap into it.
 *
 * `["sh", "-c", "a && b"]` is what actually runs; a bare `"a && b"` is the
 * same thing said shorter. The transform happens at PARSE, so everything
 * downstream (diff, apply, the runtime spec) only ever sees exec form and no
 * consumer has to know the shorthand exists.
 *
 * DELIBERATELY NOT offered for `startCommand` or `entrypoint`, even though
 * compose allows a string for both. Those name the container's long-running
 * process, and wrapping one in `sh -c` makes the SHELL pid 1: it does not
 * forward SIGTERM, so the app never gets its shutdown signal and dies on the
 * stop timeout instead. That is a silent, delayed failure attached to a
 * convenience, and it is not worth it. Hooks run in throwaway containers to
 * completion, so the same wrapper is harmless there.
 */
const shellOrExecForm = z.union([
  z.array(z.string()),
  z.string().transform((line) => ["sh", "-c", line]),
]);

const healthcheckSchema = z.object({
  cmd: z.array(z.string()),
  intervalMs: z.number().int().positive().max(MAX_DURATION_MS).optional(),
  timeoutMs: z.number().int().positive().max(MAX_DURATION_MS).optional(),
  retries: z.number().int().nonnegative().max(MAX_HEALTHCHECK_RETRIES).optional(),
  startMs: z.number().int().nonnegative().max(MAX_DURATION_MS).optional(),
});

const resourcesSchema = z.object({
  cpuLimit: z.number().nonnegative().max(MAX_CPUS).optional(),
  memoryMb: z.number().int().positive().max(MAX_MEMORY_MB).optional(),
  cpuReservation: z.number().nonnegative().max(MAX_CPUS).optional(),
  memoryReservationMb: z.number().int().positive().max(MAX_MEMORY_MB).optional(),
  diskMb: z.number().int().positive().max(MAX_MEMORY_MB).optional(),
  swapMb: z.number().int().positive().max(MAX_MEMORY_MB).optional(),
  pidsLimit: z.number().int().positive().max(MAX_PIDS).optional(),
});

const restartSchema = z.object({
  condition: z.enum(["none", "on-failure", "any"]),
  maxAttempts: z.number().int().nonnegative().max(MAX_RESTART_ATTEMPTS).nullable().optional(),
  delayMs: z.number().int().nonnegative().max(MAX_DURATION_MS).optional(),
  // Window (ms) over which `maxAttempts` is counted when condition is
  // `on-failure`. Matches docker swarm's restart_policy.window. Outside
  // the window, the failure counter resets to zero.
  windowMs: z.number().int().nonnegative().max(MAX_DURATION_MS).optional(),
});

// Build config. Only meaningful for git-sourced services. Discriminated
// by `builder`; each variant carries only the fields that builder
// honors. All path fields are repo-relative; they're applied relative
// to `sourceSubdir` if that's set.
//
// `watchPatterns` is shared across all builders. Globs against changed
// paths in a push event; a push only triggers a redeploy if at least
// one path matches. When unset, every push redeploys.
const watchPatterns = z.array(z.string()).optional();

// Auto-detect: inspect the repo (Dockerfile present → dockerfile; else
// railpack). No other config needed.
const buildAutoSchema = z.object({
  builder: z.literal("auto"),
  watchPatterns,
});

// Dockerfile: build from a Dockerfile in the repo. dockerfilePath
// defaults to ./Dockerfile (relative to sourceSubdir if set).
const buildDockerfileSchema = z.object({
  builder: z.literal("dockerfile"),
  dockerfilePath: z.string().nullable().optional(),
  // Where the BUILD CONTEXT is anchored for a Dockerfile inside a monorepo
  // subdir. `auto` reads the Dockerfile's COPY sources and escalates to the
  // repo root only when they demand it; see BuildDockerfileConfig.
  dockerfileContext: z.enum(DOCKERFILE_CONTEXT_MODES).nullable().optional(),
  // Plain `--build-arg key=value` pairs (not secrets, they land in image
  // history). Keys are validated to Docker's arg-name rule so a bad name fails
  // at save time, not opaquely at `docker build`.
  buildArgs: z
    .record(
      z
        .string()
        .regex(
          /^[A-Za-z_][A-Za-z0-9_]*$/,
          "build-arg name must start with a letter or underscore and contain only letters, digits, and underscores",
        ),
      z.string(),
    )
    .nullable()
    .optional(),
  watchPatterns,
});

// Railpack: zero-config builder. buildCommand overrides the detected build
// step. For static sites, `spa` enables index.html fallback routing and
// `staticRoot` overrides the served dir (default dist). `packageManager`
// (e.g. "bun@1.3.13", "pnpm@9.12.0") overrides the repo's packageManager field,
// the builder rewrites the workspace-root package.json before building.
const buildRailpackSchema = z.object({
  builder: z.literal("railpack"),
  buildCommand: z.string().nullable().optional(),
  spa: z.boolean().nullable().optional(),
  staticRoot: z.string().nullable().optional(),
  packageManager: z.string().nullable().optional(),
  // Monorepo task runner. Turbo runs OVER a workspace the package manager
  // defined, so these only apply once the repo root is a workspace and the
  // service lives in a subdir of it. `turboFilter` overrides the derived
  // --filter (the app's package name); `turboRemoteCache` opts into Turborepo
  // Remote Cache, reading TURBO_TOKEN from the service's own variables.
  buildRunner: z.enum(BUILD_RUNNERS).nullable().optional(),
  turboFilter: z.string().nullable().optional(),
  turboRemoteCache: z.boolean().nullable().optional(),
  // Build from a `turbo prune`d copy of the workspace: a smaller context and a
  // narrower install. Opt-in, and skipped automatically when it would drop
  // root-level config the build may need.
  turboPrune: z.boolean().nullable().optional(),
  watchPatterns,
});

// Compose: build/orchestrate from a docker-compose file. composePath
// defaults to ./docker-compose.yml (relative to sourceSubdir if set).
const buildComposeSchema = z.object({
  builder: z.literal("compose"),
  composePath: z.string().nullable().optional(),
  watchPatterns,
});

// Constrained to match the shared `BuildConfig` discriminated union:
// the `satisfies` ensures the zod inferred type stays in lockstep with
// the canonical TS type defined in `@otterdeploy/shared/build-config`.
export const buildSchema = z.discriminatedUnion("builder", [
  buildAutoSchema,
  buildDockerfileSchema,
  buildRailpackSchema,
  buildComposeSchema,
]) satisfies z.ZodType<BuildConfig>;

// ── Service ─────────────────────────────────────────────────────────────

const serviceCommonSchema = z.object({
  ...networkFields,
  // 0 is a deliberate scale-to-zero.
  replicas: z.number().int().nonnegative().max(MAX_REPLICAS).optional(),
  ports: z.array(portSchema).optional(),
  env: envMap.optional(),
  /** Keys in `env` the operator marked sensitive. A display flag, not storage:
   *  values are encrypted either way. It lives here because apply REPLACES the
   *  env rows, and without a declaration every apply re-inserted them
   *  unflagged — an explicit "this is a secret" toggle survived until the next
   *  apply and then silently fell back to key-name heuristics (od-w2r). */
  secrets: z.array(z.string().min(1)).optional(),
  // Exec-form start command. Array, not string. `["bun", "run", "start"]`
  // not `"bun run start"`. Wrap shell expressions yourself if you need them:
  // `["sh", "-c", "x && y"]`.
  startCommand: z.array(z.string()).nullable().optional(),
  entrypoint: z.array(z.string()).nullable().optional(),
  healthcheck: healthcheckSchema.nullable().optional(),
  resources: resourcesSchema.optional(),
  restart: restartSchema.optional(),
  // Lifecycle hooks. Exec-form, run in order, each in a throwaway
  // container off the new image. preDeploy runs after the build but
  // before the new replicas take traffic (db migrations); postDeploy runs
  // after the new task reaches running (cache warmup, smoke checks).
  //
  // A plain string is accepted as shorthand for `["sh", "-c", <string>]`,
  // because the thing people write here is a shell line
  // ("bun run db:migrate && bun run db:seed") and rejecting it taught
  // nothing: the error said `expected array, received string` with no hint
  // that exec form was wanted (od-3kvm).
  preDeploy: shellOrExecForm.nullable().optional(),
  postDeploy: shellOrExecForm.nullable().optional(),
  // Public domains the service serves. Apply adds a declared domain the
  // service does not have yet (on create, and on any later apply); it never
  // removes one, because domains are also managed in the resource's domains
  // UI, so a domain dropped from the manifest stays until removed there.
  // Requires the service to declare an http port.
  domains: z
    .array(
      z.object(
        {
          domain: z.string().min(1),
          primary: z.boolean().optional(),
        },
        { error: 'each domain is an object: { domain: "app.example.com", primary?: true }' },
      ),
    )
    .optional(),
  /**
   * Which machine this runs on, by server NAME.
   *
   * A name, not an id, for the same reason a hostable database's `host` names
   * another resource by name: a manifest is checked into a repo and applied to
   * a different install, where the id of "the box in Frankfurt" is different
   * and its name is not. An unknown name is refused at apply rather than
   * silently degrading to "anywhere" — placement that quietly does nothing is
   * how a volume ends up on the wrong disk.
   *
   * Create-time only, and deliberately not diffed for drift: MOVING a live
   * resource has to roll it (and, if it has a volume, abandon that volume),
   * which an apply must never do implicitly. `service.setPlacement` is the one
   * surface that moves something, exactly as `domains` above is a create-time
   * seed with its own UI afterwards.
   */
  server: z.string().min(1).optional(),
});

const imageServiceSchema = serviceCommonSchema.extend({
  source: z.literal("image"),
  image: z.string().min(1),
});

const gitServiceSchema = serviceCommonSchema.extend({
  source: z.literal("git"),
  // Portable repo reference: "owner/repo", or with its host in front
  // ("git.example.com/group/repo") for a repo on a connected GitLab, because
  // both hosts can have one of the same name. Resolved to the internal git_repo
  // row by fullName within the org's installations on apply, so no opaque id
  // lands on disk (mirrors compose's portable `gitRepoUrl`). A public repo
  // connected by URL also has a fullName and resolves the same way. Optional:
  // a git service may stage unbound and only its build fails, clearly, until
  // bound. Each git service owns its own repo. Two services in one project can
  // build from two different repos.
  repo: z
    .string()
    .min(1)
    .refine((v) => parseRepoRef(v) !== null, {
      error: 'repo must be "owner/name", or "host/group/name" for a GitLab repository',
    })
    .optional(),
  // Branch whose pushes deploy this service. Optional. Falls back to the
  // repo's default branch at resolve time.
  branch: z.string().min(1).nullable().optional(),
  sourceSubdir: z.string().nullable().optional(),
  build: buildSchema.optional(),
  // Per-service image target: fully-qualified image repository, no tag (the
  // builder appends <sha> + :latest). Optional → registry-less local build
  // (image stays in the host daemon). The push credential is matched from the
  // shared registry library by this string's host at build time.
  imageRepository: z.string().min(1).nullable().optional(),
  // Per-service PR-preview opt-in: a pull_request on this service's repo
  // rebuilds it into the PR's preview environment. Declared-only (same
  // convention as publicEnabled on databases): omitted → the toggle is
  // live-managed and Apply leaves it alone, so pre-existing manifests can't
  // phantom-revert a live toggle.
  previews: z.boolean().optional(),
});

// Source the build from a tarball uploaded at deploy time (`otterdeploy deploy`
// tars the local project and streams it to the control plane), then build it on
// the server with the same railpack/Dockerfile pipeline as a git service, no
// GitHub binding. The manifest only marks the service as upload-sourced; the
// bytes are supplied per-deploy, not declared here (an upload service with no
// tarball yet simply has no build until one is pushed). Reuses the git service's
// build/subdir/imageRepository fields verbatim.
const uploadServiceSchema = serviceCommonSchema.extend({
  source: z.literal("upload"),
  sourceSubdir: z.string().nullable().optional(),
  build: buildSchema.optional(),
  imageRepository: z.string().min(1).nullable().optional(),
});

export const serviceSchema = z
  .discriminatedUnion("source", [imageServiceSchema, gitServiceSchema, uploadServiceSchema])
  .refine(
    (s) =>
      !s.network ||
      s.network.enabled === false ||
      (!s.domains?.length &&
        !s.ports?.some((p) => p.protocol === "udp" || p.appProtocol === "tcp") &&
        !(s.source === "git" && s.previews)),
    "NetBird HTTPS cannot be combined with public domains, published ports or public previews.",
  )
  .refine((s) => {
    // Omitted ports use the existing service's metadata at apply time.
    // Validate before the normalizer can silently promote the first port.
    if (!s.network || s.network.enabled === false || s.ports === undefined) return true;
    const port = s.network.targetPort;
    if (port !== undefined) return s.ports.some((p) => p.container === port);
    return s.ports.length === 1 || s.ports.filter((p) => p.primary).length === 1;
  }, "Choose a declared HTTP port with network.targetPort or mark one HTTP port as primary.");
export type ServiceManifest = z.infer<typeof serviceSchema>;

// ── Databases ───────────────────────────────────────────────────────────
//
// Engine is the discriminator inside each database block. Each engine has
// its own valid fields; unknown engine-specific keys are rejected.

const databaseCommonSchema = z.object({
  resources: resourcesSchema.optional(),
  publicEnabled: z.boolean().optional(),
  // Opt this database into PR-preview branching (an isolated per-PR copy).
  // Declared-only: omitted leaves the live toggle alone. Default off. An
  // unbranched database is shared with the base by preview services.
  previews: z.boolean().optional(),
  // Extra container env injected alongside the derived POSTGRES_* / etc.
  // Same ref grammar as service env.
  extraEnv: envMap.optional(),
  /**
   * Machine this database runs on, by server NAME. Same create-time-seed rules
   * as a service's `server` (see serviceCommonSchema), with one difference: a
   * database IS diffed, because the machine it is on is where its data is. An
   * apply shows a `server` that disagrees with the live one and refuses to act
   * on it; only naming the machine it already runs on is applied.
   *
   * Omitted, the database is pinned to the control plane when it is created
   * (lib/database-home.ts). Not valid beside `host`: a database inside another
   * server has no machine of its own (reportHostedPlacements).
   */
  server: z.string().min(1).optional(),
});

/**
 * Fields only a database that can SHARE a server carries.
 *
 * `host` names another database resource by name — the same way `${{name.VAR}}`
 * refs address one — rather than by id, because a manifest has to survive being
 * checked into a repo and applied to a different install. Declaring it means
 * "this is a logical database inside that server", so no container, no volume
 * and no placement of its own (so `server` beside it is refused).
 *
 * Create-time only. Moving a live database between servers means copying its
 * data, which a manifest apply must never do implicitly, so a changed `host` is
 * refused rather than silently re-homed.
 */
const hostableSchema = z.object({
  host: z.string().min(1).optional(),
  connectionLimit: z.number().int().positive().max(10_000).optional(),
});

const postgresSchema = databaseCommonSchema.extend(hostableSchema.shape).extend({
  engine: z.literal("postgres"),
  version: z.string().min(1).optional(),
  extensions: z.array(z.string()).optional(),
});

const redisSchema = databaseCommonSchema.extend({
  engine: z.literal("redis"),
  version: z.string().min(1).optional(),
  maxmemoryPolicy: z
    .enum([
      "noeviction",
      "allkeys-lru",
      "allkeys-lfu",
      "allkeys-random",
      "volatile-lru",
      "volatile-lfu",
      "volatile-random",
      "volatile-ttl",
    ])
    .optional(),
});

const mariadbSchema = databaseCommonSchema.extend(hostableSchema.shape).extend({
  engine: z.literal("mariadb"),
  version: z.string().min(1).optional(),
});

const mongodbSchema = databaseCommonSchema.extend(hostableSchema.shape).extend({
  engine: z.literal("mongodb"),
  version: z.string().min(1).optional(),
});

export const databaseSchema = z.discriminatedUnion("engine", [
  postgresSchema,
  redisSchema,
  mariadbSchema,
  mongodbSchema,
]);
export type DatabaseManifest = z.infer<typeof databaseSchema>;

// ── Compose stacks ──────────────────────────────────────────────────────
//
// A compose stack is a Docker Compose file deployed as one unit (N swarm
// services on the project overlay net). `source` is the discriminator:
// `inline` carries the raw YAML; `git` points at a public repo whose
// compose file the builder resolves. `env` seeds the project variables the
// file's `${VAR}` refs resolve against. A create-time seed (like service
// `domains`), intentionally not diffed for drift. `exposed` maps a
// `service:port` to a public domain. See docs/designs/compose.md.

// Compose `${VAR}` names are author-chosen and NOT restricted to UPPER_SNAKE
// the way service env keys are (a compose file may use `${db_password}`), so
// this map is deliberately looser than the service/database `envMap`.
const composeEnvMap = z.record(z.string().min(1), z.string());

/**
 * Per-CHILD env for a stack, keyed by the file's own compose service key
 * (`db`, not the renamed `autumn-db`): the key is the one thing that survives
 * `pickResourceName` and `pickInternalHostname`.
 *
 * Distinct from `env` above, which seeds the PROJECT variables the file's
 * `${VAR}` refs read. This is a child's own container env, which until now
 * lived only in DB rows — invisible to `otd export`, to DR restore and to the
 * diff, so a stack rebuilt from its manifest came back without it (od-uhot).
 *
 * A create-time seed, like the compose file's own env: env is the operator's
 * once a child exists, and a later manifest apply must not clobber a value
 * they tuned.
 */
const composeServicesMap = z.record(
  z.string().min(1),
  z.object({ env: composeEnvMap.optional(), ...networkFields }),
);

const composeExposedSchema = z.object({
  service: z.string().min(1),
  port: z.number().int().positive().max(PORT_MAX),
  domain: z.string().optional(),
});

const composeInlineSchema = z.object({
  source: z.literal("inline"),
  // The designated compose file's content (single-file stacks set only this).
  content: z.string().min(1),
  // Multi-file stack: compose file + supporting files (Dockerfiles/build
  // contexts, env_file targets, bind-mounted scripts). `composePath` names the
  // compose entry; `content` mirrors it.
  //
  // `interpolate` has to be declared HERE, not just on the compose contract:
  // the wizard stages into the manifest first, so an undeclared key is
  // stripped by this parse and the flag never reaches the deploy. The file
  // then materializes with its `${VAR}` refs intact and the container starts
  // against literal `${…}` text — which is exactly how the NetBird template
  // shipped broken (crash loop on `parse "rels://${NETBIRD_DOMAIN}"`).
  files: z
    .array(
      z.object({
        path: z.string(),
        content: z.string(),
        interpolate: z.boolean().optional(),
      }),
    )
    .optional(),
  composePath: z.string().nullable().optional(),
  env: composeEnvMap.optional(),
  // Per-child container env; see composeServicesMap.
  services: composeServicesMap.optional(),
  exposed: z.array(composeExposedSchema).optional(),
  // Brand mark for the graph node (SvglLogo search string), set when the stack
  // is deployed from a template. Presentation-only.
  logoBrand: z.string().max(64).optional(),
  /** Machine every service in this stack runs on, by server NAME. Same
   *  create-time-seed rules as a service's `server`; see serviceCommonSchema. */
  server: z.string().min(1).optional(),
});

const composeGitSchema = z.object({
  source: z.literal("git"),
  // Bind by repo id (private-capable, from the repo picker) OR a raw public URL
  // (legacy paste). At least one must be present; gitRepoId wins when both are.
  gitRepoId: z.string().nullable().optional(),
  gitRepoUrl: z.string().nullable().optional(),
  gitRef: z.string().nullable().optional(),
  composePath: z.string().nullable().optional(),
  // Root directory within the repo the stack builds from.
  sourceSubdir: z.string().nullable().optional(),
  env: composeEnvMap.optional(),
  // Per-child container env; see composeServicesMap.
  services: composeServicesMap.optional(),
  exposed: z.array(composeExposedSchema).optional(),
  // Brand mark for the graph node (SvglLogo search string), set when the stack
  // is deployed from a template. Presentation-only.
  logoBrand: z.string().max(64).optional(),
  /** Machine every service in this stack runs on, by server NAME. Same
   *  create-time-seed rules as a service's `server`; see serviceCommonSchema. */
  server: z.string().min(1).optional(),
});

export const composeSchema = z
  .discriminatedUnion("source", [composeInlineSchema, composeGitSchema])
  .refine(
    (stack) =>
      !stack.exposed?.some((e) => {
        const network = stack.services?.[e.service]?.network;
        return network && network.enabled !== false;
      }),
    "A Compose service cannot be published publicly and served through NetBird.",
  );
export type ComposeManifest = z.infer<typeof composeSchema>;

// ── Named resource maps ────────────────────────────────────────────────
//
// Identity is the map key (the user-chosen name). Resource names share the
// `resource.name` slug shape: lowercase letters, digits, dashes; starts
// with a letter; <= 63 chars (matches docker service name limits).

const resourceName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, {
  error: "resource name must be lowercase letters, digits, and dashes; 1–63 chars",
});

/**
 * `host` puts a database inside another database's server, and it lives
 * wherever that server does. A `server` beside it can only be ignored or
 * contradict it, so the pair is refused where it is written.
 */
function reportHostedPlacements(
  databases: Record<string, { host?: string; server?: string } | null>,
  ctx: z.core.$RefinementCtx,
): void {
  for (const [name, spec] of Object.entries(databases)) {
    if (!spec?.host || !spec.server) continue;
    ctx.addIssue({
      code: "custom",
      path: [name, "server"],
      message: `"${name}" runs inside the shared server "${spec.host}", so it has no placement of its own. Remove \`server\`, or set it on "${spec.host}".`,
    });
  }
}

const servicesMap = z.record(resourceName, serviceSchema);
// The check rides the MAP, not manifestSchema: merge.ts re-validates a merged
// environment through this map alone, and an environment can add `server` to a
// database whose base declares `host`.
const databasesMap = z.record(resourceName, databaseSchema).superRefine(reportHostedPlacements);
const composesMap = z.record(resourceName, composeSchema);

// ── Environment overrides ──────────────────────────────────────────────
//
// An environment block can redeclare any service/database with the same
// discriminator. The CLI deep-merges these onto the base before sending.
// Validation is intentionally permissive here. The *merged* result is
// what the server validates strictly. This block validates only that
// keys/types are well-formed, not that they're complete.

const partialServiceSchema = z.union([
  imageServiceSchema.partial(),
  gitServiceSchema.partial(),
  uploadServiceSchema.partial(),
  // Permits an override that doesn't declare `source` and just tweaks fields.
  serviceCommonSchema,
]);

const partialDatabaseSchema = z.union([
  postgresSchema.partial(),
  redisSchema.partial(),
  mariadbSchema.partial(),
  mongodbSchema.partial(),
  databaseCommonSchema,
]);

// `null` removes the resource from this environment entirely, which is the
// only way to say "this one does not exist here". merge.ts has implemented and
// documented that since it was written ("`null` value → deletes the key from
// the base"), but the value was typed as an object, so every null was rejected
// at the parse boundary and the branch could never be reached.
//
// Without it a project whose environments genuinely hold different resources
// has no way to say so: the base map is the set every environment is expected
// to have, so anything living in only one of them is reported by every OTHER
// environment's diff as a pending create. That change can be neither applied
// (it would duplicate the resource into the wrong environment) nor discarded
// (the declaration is legitimately in the applied snapshot), so the
// pending-changes bar never clears. See __tests__/environment-scoping.test.ts.
const environmentBlockSchema = z.object({
  services: z.record(resourceName, partialServiceSchema.nullable()).optional(),
  databases: z
    .record(resourceName, partialDatabaseSchema.nullable())
    .superRefine(reportHostedPlacements)
    .optional(),
  // A stack is an atomic unit, not a per-environment-tunable resource, so the
  // only thing an environment can say about one is that it is absent here.
  composes: z.record(resourceName, z.null()).optional(),
});
export type EnvironmentOverride = z.infer<typeof environmentBlockSchema>;

// ── Top-level manifest ─────────────────────────────────────────────────

/**
 * Resource names are one namespace across services, databases and compose
 * stacks, not one per map. All three become rows in one `resource` table under
 * one unique index on (project, environment, name), so `services.api` beside
 * `databases.api` used to parse fine and then fail mid-apply: the database is
 * created first and the service dies on the index, with apply not
 * transactional across phases.
 *
 * Checked per environment as well as on the base, because an environment block
 * can add a name, or free one with `null`.
 */
const RESOURCE_KINDS = ["a service", "a database", "a compose stack"] as const;

function reportNameCollisions(
  ctx: z.core.$RefinementCtx,
  path: (string | number)[],
  names: Record<(typeof RESOURCE_KINDS)[number], Iterable<string>>,
  /** Collisions already reported on the base, which every environment
   *  inherits: reported once, not once more per environment. */
  alreadyReported: ReadonlySet<string> = new Set(),
): Set<string> {
  const colliding = new Set<string>();
  const kindsByName = new Map<string, string[]>();
  for (const kind of RESOURCE_KINDS) {
    for (const name of names[kind]) {
      kindsByName.set(name, [...(kindsByName.get(name) ?? []), kind]);
    }
  }
  for (const [name, kinds] of kindsByName) {
    if (kinds.length < 2) continue;
    colliding.add(name);
    if (alreadyReported.has(name)) continue;
    ctx.addIssue({
      code: "custom",
      path,
      message: `"${name}" is declared as ${kinds.join(" and ")}. Services, databases and compose stacks share one set of names, so each name must be unique across all three.`,
    });
  }
  return colliding;
}

/** The names an environment ends up with: the base map, plus what its block
 *  declares, minus what it sets to `null` (resource absent here). */
function namesInEnvironment(
  base: Record<string, unknown>,
  override: Record<string, unknown> | undefined,
): Set<string> {
  const names = new Set(Object.keys(base));
  for (const [name, value] of Object.entries(override ?? {})) {
    if (value === null) names.delete(name);
    else names.add(name);
  }
  return names;
}

export const manifestSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(MANIFEST_SCHEMA_VERSION).optional(),
    project: zSlug(ID_PREFIX.project),
    services: servicesMap.default({}),
    databases: databasesMap.default({}),
    // Compose stacks. Optional + defaulted so manifests written before compose
    // joined the manifest still parse. An environment can leave one out (`null`
    // in its block) but not tune it: a stack is an atomic unit in v1.
    composes: composesMap.default({}),
    environments: z.record(z.string().min(1), environmentBlockSchema).optional(),
  })
  .superRefine((manifest, ctx) => {
    const composes = Object.keys(manifest.composes);
    const inBase = reportNameCollisions(ctx, [], {
      "a service": Object.keys(manifest.services),
      "a database": Object.keys(manifest.databases),
      "a compose stack": composes,
    });
    for (const [environment, block] of Object.entries(manifest.environments ?? {})) {
      reportNameCollisions(
        ctx,
        ["environments", environment],
        {
          "a service": namesInEnvironment(manifest.services, block.services),
          "a database": namesInEnvironment(manifest.databases, block.databases),
          "a compose stack": namesInEnvironment(manifest.composes, block.composes),
        },
        inBase,
      );
    }
  });

export type Manifest = z.infer<typeof manifestSchema>;
