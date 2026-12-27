/**
 * Pure mappers: wizard form state → manifest service/database specs.
 *
 * The wizard collects far more than the old create path persisted. Env
 * vars, resource sizing, replicas, the chosen builder, and silently
 * dropped all of it, so a freshly-created resource ignored everything the
 * operator configured. These helpers fold that state into the manifest
 * spec the reconciler actually reads, so "what you filled in" == "what
 * gets deployed". Kept side-effect free + framework-free so they're unit
 * testable and don't bloat the wizard past its file-length cap.
 */

import type { Manifest } from "@otterdeploy/api/manifest";
import type { BuildConfig } from "@otterdeploy/shared/build-config";

import { RESOURCE_PRESETS } from "@/features/projects/data/service-kinds";
import {
  buildHttpHealthcheckCmd,
  isValidHealthcheckPath,
  normalizeHealthcheckPath,
} from "@/features/resources/components/service/tabs/settings/healthcheck-http";

import type { Port } from "./form-fields/ports-field";
import type { Var } from "./form-fields/variables-field";

type ServiceSpec = Manifest["services"][string];
type DatabaseSpec = Manifest["databases"][string];

interface ManifestPort {
  container: number;
  protocol?: "tcp" | "udp";
  appProtocol?: "http" | "tcp";
  primary?: boolean;
}

interface ManifestResources {
  cpuLimit: number;
  memoryMb: number;
}

interface ManifestHealthcheck {
  cmd: string[];
  intervalMs?: number;
  timeoutMs?: number;
  retries?: number;
}

// Manifest env keys must be UPPER_SNAKE (matches the zod `envMap` rule).
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
// App-protocol grouping: anything HTTP-shaped advertises as `http` so the
// proxy/route layer can terminate it; everything else is raw `tcp`.
const HTTP_PROTOCOLS = new Set(["http", "http2", "grpc"]);

/**
 * Wizard variable rows → manifest env map. A row flagged secret with no
 * typed value becomes the `${secret}` sentinel (value supplied later via
 * `otterdeploy env set`); a secret row WITH a value stores the value
 * (the operator typed it, so honor it, the manifest is plaintext at rest).
 * Keys that don't satisfy the UPPER_SNAKE rule are dropped rather than
 * failing the whole create.
 */
export function envFromVars(vars: Var[]): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  for (const v of vars) {
    const key = v.key.trim();
    if (!ENV_KEY_RE.test(key)) continue;
    env[key] = v.secret && v.value.trim() === "" ? "${secret}" : v.value;
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

/** Resource preset (or custom sliders) → manifest cpu/memory limits. */
export function resourcesFromForm(
  presetId: string,
  customCpu: number,
  customMem: number,
): ManifestResources | undefined {
  if (presetId === "custom") {
    return { cpuLimit: customCpu, memoryMb: customMem };
  }
  const preset = RESOURCE_PRESETS.find((p) => p.id === presetId);
  if (!preset || preset.cpu == null || preset.mem == null) return undefined;
  return { cpuLimit: preset.cpu, memoryMb: preset.mem };
}

/**
 * Wizard port rows → manifest `domains` (the create-time seed Apply feeds
 * through `seedServiceDomains`: route + expose on create). This is what the
 * Networking step's Public toggle actually becomes. Before this mapper
 * existed the toggle and its hostname were silently dropped and every
 * "public" service came out internal-only.
 *
 * A public row with a typed hostname contributes it verbatim; public rows
 * with no hostname fall back (once) to `derivedHost`: the server-resolved
 * FQDN the wizard previews (`project.resource.publicHostPreview`). First
 * domain is primary, mirroring portsToManifest's first-is-primary rule.
 */
export function domainsFromPorts(
  ports: Port[],
  derivedHost: string | null | undefined,
): Array<{ domain: string; primary?: boolean }> | undefined {
  const hosts: string[] = [];
  let wantsDerived = false;
  for (const p of ports) {
    if (!p.public || p.port <= 0) continue;
    const host = p.host.trim().toLowerCase();
    if (host === "") wantsDerived = true;
    else if (!hosts.includes(host)) hosts.push(host);
  }
  if (wantsDerived && derivedHost && !hosts.includes(derivedHost)) hosts.push(derivedHost);
  if (hosts.length === 0) return undefined;
  return hosts.map((domain, i) => (i === 0 ? { domain, primary: true } : { domain }));
}

/** Wizard port rows → manifest ports. First row is primary. */
export function portsToManifest(ports: Port[]): ManifestPort[] {
  const out: ManifestPort[] = [];
  for (const p of ports) {
    if (p.port <= 0) continue;
    out.push({
      container: p.port,
      protocol: p.protocol === "udp" ? "udp" : "tcp",
      appProtocol: HTTP_PROTOCOLS.has(p.protocol) ? "http" : "tcp",
      // First kept port is primary (matches the old filter-then-index-0).
      primary: out.length === 0,
    });
  }
  return out;
}

/**
 * Wizard health fields → manifest healthcheck. Empty path = no healthcheck
 * (opt-in, a probe most apps don't serve would block every rollout).
 * Reuses the exact portable wget||curl `CMD-SHELL` probe the post-create
 * settings card writes (healthcheck-http.ts), aimed at the primary port,
 * so the wizard and the settings card describe one and the same check.
 */
export function healthcheckFromForm(input: {
  path: string;
  intervalSec: number;
  timeoutSec: number;
  retries: number;
  ports: ManifestPort[];
}): ManifestHealthcheck | undefined {
  if (input.path.trim() === "") return undefined;
  const port = input.ports.find((p) => p.primary)?.container ?? input.ports[0]?.container;
  if (port === undefined) return undefined; // nothing to probe (portless kinds)
  const path = normalizeHealthcheckPath(input.path);
  if (!isValidHealthcheckPath(path)) return undefined; // schema blocks this; belt & braces
  return {
    cmd: buildHttpHealthcheckCmd({ path, port }),
    intervalMs: Math.round(input.intervalSec * 1000),
    timeoutMs: Math.round(input.timeoutSec * 1000),
    retries: input.retries,
  };
}

const STATIC_SITE_PORT: ManifestPort = {
  container: 80,
  protocol: "tcp",
  appProtocol: "http",
  primary: true,
};

function staticSiteBuildConfig(input: ServiceSpecInput): BuildConfig {
  return {
    builder: "railpack",
    ...(input.spa ? { spa: true } : {}),
    // staticRoot is resolved RELATIVE TO THE APP SUBDIR by the builder, which
    // prepends the subdir itself for workspace monorepos (railpack.ts
    // resolveBuildLayout). Emitting the repo-root-relative `${root}/dist` here
    // double-prefixed it → `apps/web/apps/web/dist` and the build's COPY failed.
    ...(input.root ? { staticRoot: "dist" } : {}),
  };
}

/** Attach derived watch patterns to a build config, if there are any. Kept
 *  separate from the builder choice: `watchPatterns` is shared by every
 *  variant, so it applies the same way whichever builder was picked. */
function withWatchPatterns(build: BuildConfig, patterns: string[] | undefined): BuildConfig {
  if (!patterns || patterns.length === 0) return build;
  return { ...build, watchPatterns: patterns };
}

/** Builder picker id → manifest BuildConfig. Builders without a manifest
 *  variant (buildpack, static) fall back to auto-detect. */
export function buildFromBuilderId(builderId: string): BuildConfig {
  switch (builderId) {
    case "dockerfile":
      return { builder: "dockerfile" };
    case "railpack":
      return { builder: "railpack" };
    case "compose":
      return { builder: "compose" };
    default:
      return { builder: "auto" };
  }
}

export interface ServiceSpecInput {
  source: "image" | "git";
  /** Wizard kind id (app/worker/static/docker/…). Static forces the
   *  railpack builder so the build produces a Caddy static image. */
  kindId: string;
  image: string;
  ports: Port[];
  variables: Var[];
  replicas: number;
  presetId: string;
  customCpu: number;
  customMem: number;
  builderId: string;
  /** Static-kind only: serve index.html for unmatched routes (SPA). */
  spa: boolean;
  /** HTTP health-check path ("" = no container healthcheck). */
  healthPath: string;
  healthInterval: number;
  healthTimeout: number;
  healthRetries: number;
  /** Repo-relative root directory for git sources ("" = repo root). */
  root: string;
  /** Machine this runs on, by server NAME. Emitted as the manifest's `server`,
   *  a create-time seed apply resolves against this org's machines. */
  serverName?: string;
  /** Server-derived watch patterns for a workspace app at `root` (from
   *  `git.inspectRepo`): its own directory plus the directories of the
   *  workspace packages it depends on, transitively, plus the root build
   *  files. Empty outside a monorepo. Seeded onto the build config so a
   *  monorepo service doesn't rebuild every app on every push. */
  watchPatterns?: string[];
  /** Portable "owner/repo" of the bound repo (git sources). Emitted as the
   *  manifest's `repo` so apply resolves the git_repo binding. Without it the
   *  service stages unbound and its build fails "no git repo binding". */
  repo?: string;
  /** Branch whose pushes deploy this git service. "" → repo default at apply. */
  branch?: string;
  /** Server-resolved public FQDN used for public port rows whose hostname
   *  was left empty (fetched from `project.resource.publicHostPreview`).
   *  Null/undefined when nothing needs deriving or the preview failed. */
  derivedPublicHost?: string | null;
}

/** Assemble the full manifest service spec from wizard state. */
export function buildServiceSpec(input: ServiceSpecInput): ServiceSpec {
  const env = envFromVars(input.variables);
  const resources = resourcesFromForm(input.presetId, input.customCpu, input.customMem);
  const ports = input.kindId === "static" ? [STATIC_SITE_PORT] : portsToManifest(input.ports);
  // Static sites never saw the health card (the Caddy image serves "/"
  // regardless): skip rather than probing a path the operator never set.
  const healthcheck =
    input.kindId === "static"
      ? undefined
      : healthcheckFromForm({
          path: input.healthPath,
          intervalSec: input.healthInterval,
          timeoutSec: input.healthTimeout,
          retries: input.healthRetries,
          ports,
        });
  // The Networking step's Public toggle, honored: public rows become the
  // manifest's create-time `domains` seed (Apply wires the proxy route and
  // exposes the service). Static kinds keep their existing route handling.
  // The wizard shows them no per-port Public toggle to honor.
  const domains =
    input.kindId === "static" ? undefined : domainsFromPorts(input.ports, input.derivedPublicHost);
  const common = {
    ports,
    ...(env ? { env } : {}),
    ...(input.replicas > 1 ? { replicas: input.replicas } : {}),
    ...(resources ? { resources } : {}),
    ...(healthcheck ? { healthcheck } : {}),
    ...(domains ? { domains } : {}),
    ...(input.serverName ? { server: input.serverName } : {}),
  };
  if (input.source === "image") {
    return { source: "image", image: input.image, ...common };
  }
  // Static sites always build with railpack (which emits a Caddy image to
  // serve the assets); the SPA toggle becomes an index.html fallback.
  // Every other compute kind honors the picked builder.
  const build = withWatchPatterns(
    input.kindId === "static" ? staticSiteBuildConfig(input) : buildFromBuilderId(input.builderId),
    input.watchPatterns,
  );
  return {
    source: "git",
    // Bind the repo so apply can resolve it. The whole point that was missing.
    ...(input.repo ? { repo: input.repo } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.root ? { sourceSubdir: input.root } : {}),
    build,
    ...common,
  };
}

export interface DatabaseSpecInput {
  engine: "postgres" | "redis" | "mariadb" | "mongodb";
  publicEnabled: boolean;
  extensions: string[];
  version: string | null;
  /** Name of the server this database runs inside, or null for a dedicated
   *  container. Engines that can't host tenants ignore it. */
  hostName: string | null;
  /** Machine to run on, by server name. Ignored inside a shared server, which
   *  decides that for every database in it. */
  serverName: string | null;
  connectionLimit: number | null;
  presetId: string;
  customCpu: number;
  customMem: number;
}

/**
 * Assemble the full manifest database spec from wizard state.
 *
 * Deliberately carries NO storage/backup fields: the manifest `databaseSchema`
 * and the DB provisioner (`ProvisionSwarmDatabaseInput`) support none of
 * volume sizing, auto-grow, encryption-at-rest, backup policy, PITR, or HA
 * replicas: the storage step is informational-only for the same reason.
 * Backups are live-managed schedules created after deploy on the Backups page.
 */
export function buildDatabaseSpec(input: DatabaseSpecInput): DatabaseSpec {
  const resources = resourcesFromForm(input.presetId, input.customCpu, input.customMem);
  // Redis can't be hosted, so a stale pick must not cost it its own server.
  const hostName = input.engine === "redis" ? null : input.hostName;
  const base = {
    ...(input.publicEnabled ? { publicEnabled: true } : {}),
    ...(resources ? { resources } : {}),
    ...(input.version ? { version: input.version } : {}),
    ...(input.serverName && !hostName ? { server: input.serverName } : {}),
  };
  // Only the engines whose manifest variant accepts them. Redis has no
  // isolated-tenant model, so its schema carries neither key and spreading
  // them in would fail validation rather than being ignored.
  const hosted = {
    ...(hostName ? { host: hostName } : {}),
    ...(hostName && input.connectionLimit ? { connectionLimit: input.connectionLimit } : {}),
  };
  // Exhaustive per-engine branches: each returns with a literal discriminant,
  // which is what lets the union type check without a cast.
  switch (input.engine) {
    case "postgres":
      return {
        engine: "postgres",
        ...base,
        ...hosted,
        ...(input.extensions.length > 0 ? { extensions: input.extensions } : {}),
      };
    case "redis":
      return { engine: "redis", ...base };
    case "mariadb":
      return { engine: "mariadb", ...base, ...hosted };
    case "mongodb":
      return { engine: "mongodb", ...base, ...hosted };
  }
}
