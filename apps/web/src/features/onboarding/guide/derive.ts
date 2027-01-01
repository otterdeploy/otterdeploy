/**
 * Findings to proposals: the services, env rows and databases the guide puts
 * in front of the person, and the review rows over them.
 */
import { frameworkDefaultPort } from "@otterdeploy/shared/framework";

import type { AppFinding, Decision, GuideState, RepoFinding } from "./state";
import type { InspectEnv, InspectRepo } from "./types";

/** Workspace packages worth deploying: apps (under apps/, services/, …), not
 *  the shared libraries a monorepo also lists. Capped so a huge workspace
 *  does not turn into twenty services. */
export function deployablePackages(packages: readonly string[]): string[] {
  const appDirs = packages.filter((p) => /^(apps|services|sites|web|backend|frontend)\//.test(p));
  return (appDirs.length > 0 ? appDirs : packages).slice(0, 8);
}

/** Whether a package inspection describes something that runs. */
export function isRunnable(inspect: Pick<InspectRepo, "framework" | "dockerfile">): boolean {
  return inspect.framework !== null || inspect.dockerfile !== null;
}

export function toAppFinding(inspect: InspectRepo, env: InspectEnv | null): AppFinding {
  return {
    path: inspect.path,
    framework: inspect.framework,
    dockerfile: inspect.dockerfile
      ? { path: inspect.dockerfile.path, exposedPorts: inspect.dockerfile.exposedPorts }
      : null,
    watchPatterns: inspect.watchPatterns,
    envKeys: env?.keys ?? [],
    envTemplate: env?.templateFile ?? null,
  };
}

// ─── Findings → proposed services ────────────────────────────────────

export interface ProposedService {
  /** Stable row id: `<repoId>:<path>`. */
  id: string;
  name: string;
  repoId: string;
  repo: string;
  path: string;
  branch: string | null;
  framework: string | null;
  builder: "auto" | "dockerfile";
  port: number | null;
  /** Where the answer came from, as a file path in the repo. */
  source: string;
  watchPatterns: string[];
  envKeys: string[];
  envTemplate: string | null;
}

export const resourceName = (raw: string): string => {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 40);
  return cleaned.length > 0 ? cleaned : "app";
};

const lastSegment = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

function portFor(app: AppFinding): number | null {
  return app.dockerfile?.exposedPorts[0] ?? frameworkDefaultPort(app.framework);
}

function sourceOf(app: AppFinding): string {
  if (app.dockerfile) return app.dockerfile.path;
  return app.path ? `${app.path}/package.json` : "package.json";
}

/** A unique-name allocator: names become manifest keys across the project. */
function nameAllocator(reserved: readonly string[]) {
  const taken = new Set(reserved);
  return (base: string) => {
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
    taken.add(name);
    return name;
  };
}

function proposeApp(
  state: GuideState,
  finding: RepoFinding,
  app: AppFinding,
  unique: (base: string) => string,
): ProposedService {
  const id = `${finding.id}:${app.path}`;
  const fix = state.fixes[id];
  const repoName = finding.fullName.split("/").at(-1) ?? finding.fullName;
  const base = resourceName(app.path === "" ? repoName : lastSegment(app.path));
  return {
    id,
    name: unique(fix?.name ? resourceName(fix.name) : base),
    repoId: finding.id,
    repo: finding.fullName,
    path: app.path,
    branch: state.fixes[`${finding.id}:branch`]?.branch ?? finding.defaultBranch,
    framework: app.framework,
    builder: app.dockerfile ? "dockerfile" : "auto",
    port: fix?.port === undefined ? portFor(app) : fix.port,
    source: sourceOf(app),
    watchPatterns: app.watchPatterns,
    envKeys: app.envKeys,
    envTemplate: app.envTemplate,
  };
}

/** One service per deployable app, before the person's corrections. Names are
 *  unique across the whole project (they become manifest keys). */
export function proposeServices(state: GuideState): ProposedService[] {
  const unique = nameAllocator(["postgres", "redis"]);
  return state.repoIds.flatMap((repoId) => {
    const finding = state.findings[repoId];
    if (!finding || finding.error) return [];
    return finding.apps.map((app) => proposeApp(state, finding, app, unique));
  });
}

// ─── Findings → proposed environment ─────────────────────────────────

export type EnvProposal =
  | { kind: "database"; engine: "postgres" | "redis"; value: string }
  | { kind: "generate" }
  | { kind: "public-url"; value: string }
  | { kind: "literal"; value: string }
  | { kind: "secret" }
  | { kind: "value" };

export interface EnvRow {
  /** `env:<serviceId>:<KEY>`: stable when the service is renamed. */
  id: string;
  serviceId: string;
  service: string;
  key: string;
  proposal: EnvProposal;
  source: string;
}

const POSTGRES_KEY = /^(DATABASE_URL|DB_URL|POSTGRES(QL)?_URL|PG_URL|PRISMA_DATABASE_URL)$/;
const REDIS_KEY = /^(REDIS_URL|REDIS_URI|CACHE_URL|KV_URL|VALKEY_URL)$/;
const GENERATED_KEY =
  /^(SESSION_SECRET|AUTH_SECRET|NEXTAUTH_SECRET|BETTER_AUTH_SECRET|JWT_SECRET|SECRET_KEY_BASE|APP_SECRET|COOKIE_SECRET|ENCRYPTION_KEY)$/;
const PUBLIC_URL_KEY =
  /^(NEXT_PUBLIC_SITE_URL|NEXT_PUBLIC_APP_URL|NEXTAUTH_URL|BETTER_AUTH_URL|PUBLIC_URL|SITE_URL|APP_URL|BASE_URL|ORIGIN|VITE_APP_URL|PUBLIC_SITE_URL)$/;
const SECRET_KEY = /(SECRET|_KEY$|TOKEN|PASSWORD|PASSWD|DSN|PRIVATE)/;

/** The address a service gets: `<service>-<project>.<suffix>`. */
export const publicUrl = (service: string, project: string, suffix: string) =>
  `https://${service}-${project}.${suffix}`;

export function proposeEnv(
  services: readonly ProposedService[],
  ctx: { projectSlug: string; publishSuffix: string | null },
): EnvRow[] {
  const rows: EnvRow[] = [];
  for (const svc of services) {
    for (const key of svc.envKeys) {
      const proposal = classifyKey(key, svc, ctx);
      rows.push({
        id: `env:${svc.id}:${key}`,
        serviceId: svc.id,
        service: svc.name,
        key,
        proposal,
        source: svc.envTemplate ?? ".env.example",
      });
    }
  }
  return rows;
}

function classifyKey(
  key: string,
  svc: ProposedService,
  ctx: { projectSlug: string; publishSuffix: string | null },
): EnvProposal {
  if (POSTGRES_KEY.test(key))
    return { kind: "database", engine: "postgres", value: "${database:postgres.url}" };
  if (REDIS_KEY.test(key))
    return { kind: "database", engine: "redis", value: "${database:redis.url}" };
  if (GENERATED_KEY.test(key)) return { kind: "generate" };
  if (PUBLIC_URL_KEY.test(key) && ctx.publishSuffix && svc.port !== null)
    return { kind: "public-url", value: publicUrl(svc.name, ctx.projectSlug, ctx.publishSuffix) };
  if (key === "PORT" && svc.port !== null) return { kind: "literal", value: String(svc.port) };
  if (key === "NODE_ENV") return { kind: "literal", value: "production" };
  if (SECRET_KEY.test(key)) return { kind: "secret" };
  return { kind: "value" };
}

/** A row the person must supply a value for (nothing to accept). */
export const needsValue = (row: EnvRow) =>
  row.proposal.kind === "secret" || row.proposal.kind === "value";

/** The databases the env rows ask for, minus any the person removed. */
export function proposeDatabases(
  rows: readonly EnvRow[],
  state: GuideState,
): { name: string; engine: "postgres" | "redis" }[] {
  const engines = new Set<"postgres" | "redis">();
  for (const row of rows) {
    // A deferred row, or one the person pointed at their own database, asks
    // for nothing new.
    const decision = state.decisions[row.id];
    if (row.proposal.kind === "database" && decision !== "later" && decision !== "fixed") {
      engines.add(row.proposal.engine);
    }
  }
  return [...engines]
    .map((engine) => ({ name: engine, engine }))
    .filter((db) => !state.dropped.includes(`db:${db.name}`));
}

// ─── Review rows ─────────────────────────────────────────────────────

export interface ServiceRow {
  id: string;
  kind: "layout" | "app" | "branch";
  repoId: string;
  service: ProposedService | null;
  source: string;
}

/** The services table: per repo its layout (when a monorepo), each app, and
 *  the branch that deploys. */
export function serviceRows(state: GuideState, services: readonly ProposedService[]): ServiceRow[] {
  const rows: ServiceRow[] = [];
  for (const repoId of state.repoIds) {
    const finding = state.findings[repoId];
    if (!finding || finding.error) continue;
    if (finding.monorepo) {
      rows.push({
        id: `${repoId}:layout`,
        kind: "layout",
        repoId,
        service: null,
        source: "repo root",
      });
    }
    for (const svc of services.filter((s) => s.repoId === repoId)) {
      rows.push({ id: svc.id, kind: "app", repoId, service: svc, source: svc.source });
    }
    rows.push({
      id: `${repoId}:branch`,
      kind: "branch",
      repoId,
      service: null,
      source: "default branch",
    });
  }
  return rows;
}

export const isSettled = (d: Decision | undefined) => d === "ok" || d === "fixed";

export function openServiceRows(state: GuideState, rows: readonly ServiceRow[]): number {
  return rows.filter((r) => !isSettled(state.decisions[r.id])).length;
}

/** A row's decision. A secret's value never leaves this browser tab, so its
 *  decision lives with the value: typed here means settled; after a reload it
 *  is open again rather than silently launching without it. */
export function envDecision(
  state: GuideState,
  secrets: Readonly<Record<string, string>>,
  row: EnvRow,
): Decision | undefined {
  return state.decisions[row.id] ?? (secrets[row.id] ? "fixed" : undefined);
}

export function openEnvRows(
  state: GuideState,
  rows: readonly EnvRow[],
  secrets: Readonly<Record<string, string>> = {},
): number {
  return rows.filter((r) => envDecision(state, secrets, r) === undefined).length;
}

export function laterEnvRows(state: GuideState, rows: readonly EnvRow[]): EnvRow[] {
  return rows.filter((r) => state.decisions[r.id] === "later");
}
