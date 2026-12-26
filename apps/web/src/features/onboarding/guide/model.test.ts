import { describe, expect, test } from "vite-plus/test";

import {
  buildLaunchPlan,
  deployablePackages,
  emptyState,
  envDecision,
  itemStatus,
  nextPage,
  openEnvRows,
  parseState,
  previousPage,
  proposeDatabases,
  proposeEnv,
  proposeServices,
  serviceRows,
  type GuideState,
  type RepoFinding,
} from "./model";

const storefront: RepoFinding = {
  id: "gitr_store",
  fullName: "northwind/storefront",
  defaultBranch: "main",
  monorepo: "turbo",
  committedEnv: null,
  error: null,
  apps: [
    {
      path: "apps/web",
      framework: "next",
      dockerfile: null,
      watchPatterns: ["apps/web/**"],
      envKeys: [
        "DATABASE_URL",
        "REDIS_URL",
        "SESSION_SECRET",
        "STRIPE_SECRET_KEY",
        "NEXT_PUBLIC_SITE_URL",
        "FEATURE_FLAG",
      ],
      envTemplate: "apps/web/.env.example",
    },
    {
      path: "apps/admin",
      framework: null,
      dockerfile: { path: "apps/admin/Dockerfile", exposedPorts: [8080] },
      watchPatterns: [],
      envKeys: [],
      envTemplate: null,
    },
  ],
};

const api: RepoFinding = {
  id: "gitr_api",
  fullName: "northwind/api",
  defaultBranch: "trunk",
  monorepo: null,
  committedEnv: ".env",
  error: null,
  apps: [
    {
      path: "",
      framework: null,
      dockerfile: { path: "Dockerfile", exposedPorts: [] },
      watchPatterns: [],
      envKeys: ["PORT"],
      envTemplate: ".env.example",
    },
  ],
};

const state = (over: Partial<GuideState> = {}): GuideState => ({
  ...emptyState(),
  repoIds: ["gitr_store", "gitr_api"],
  findings: { gitr_store: storefront, gitr_api: api },
  ...over,
});

const fixedRandom = (b: Uint8Array) => b.fill(1);

describe("parseState", () => {
  test("keeps valid fields and drops damaged ones", () => {
    const parsed = parseState({
      repoIds: ["gitr_x"],
      decisions: "nope",
      invites: [{ email: "a@b.c", role: "member" }],
    });
    expect(parsed.repoIds).toEqual(["gitr_x"]);
    expect(parsed.decisions).toEqual({});
    expect(parsed.invites).toHaveLength(1);
  });
  test("an absent state is the empty state", () => {
    expect(parseState(null)).toEqual(emptyState());
  });
});

describe("page order", () => {
  test("nothing picked skips reading and review", () => {
    expect(nextPage("domain", state({ repoIds: [] }))).toBe("team");
    expect(previousPage("team", state({ repoIds: [] }))).toBe("domain");
  });
  test("back from services skips the reading room", () => {
    expect(previousPage("services", state())).toBe("domain");
    expect(previousPage("repos", state())).toBeNull();
  });
});

describe("deployablePackages", () => {
  test("prefers app folders over shared libraries", () => {
    expect(deployablePackages(["apps/web", "packages/ui", "apps/admin"])).toEqual([
      "apps/web",
      "apps/admin",
    ]);
    expect(deployablePackages(["web", "lib"])).toEqual(["web", "lib"]);
  });
});

describe("proposeServices", () => {
  test("one service per app, named after its folder or repo, unique", () => {
    const services = proposeServices(state());
    expect(services.map((s) => s.name)).toEqual(["web", "admin", "api"]);
    expect(services[0]).toMatchObject({
      port: 3000,
      builder: "auto",
      branch: "main",
      path: "apps/web",
    });
    expect(services[1]).toMatchObject({
      port: 8080,
      builder: "dockerfile",
      source: "apps/admin/Dockerfile",
    });
    expect(services[2]).toMatchObject({ port: null, branch: "trunk", path: "" });
  });
  test("applies a correction to name, port and branch", () => {
    const services = proposeServices(
      state({
        fixes: {
          "gitr_api:": { name: "Backend", port: 9000 },
          "gitr_api:branch": { branch: "main" },
        },
      }),
    );
    expect(services[2]).toMatchObject({ name: "backend", port: 9000, branch: "main" });
  });
  test("a repo that failed to read proposes nothing", () => {
    const services = proposeServices(
      state({ findings: { gitr_store: storefront, gitr_api: { ...api, error: "rate limited" } } }),
    );
    expect(services.map((s) => s.name)).toEqual(["web", "admin"]);
  });
});

describe("rows", () => {
  test("services table lists layout, apps and branch per repo", () => {
    const rows = serviceRows(state(), proposeServices(state()));
    expect(rows.map((r) => r.kind)).toEqual(["layout", "app", "app", "branch", "app", "branch"]);
  });
  test("env rows classify each key", () => {
    const services = proposeServices(state());
    const rows = proposeEnv(services, {
      projectSlug: "storefront",
      publishSuffix: "northwind.dev",
    });
    const kinds = Object.fromEntries(rows.map((r) => [r.key, r.proposal.kind]));
    expect(kinds).toEqual({
      DATABASE_URL: "database",
      REDIS_URL: "database",
      SESSION_SECRET: "generate",
      STRIPE_SECRET_KEY: "secret",
      NEXT_PUBLIC_SITE_URL: "public-url",
      FEATURE_FLAG: "value",
      PORT: "value",
    });
    const site = rows.find((r) => r.key === "NEXT_PUBLIC_SITE_URL");
    expect(site?.proposal).toEqual({
      kind: "public-url",
      value: "https://web-storefront.northwind.dev",
    });
    expect(openEnvRows(state(), rows)).toBe(rows.length);
  });
});

describe("buildLaunchPlan", () => {
  test("wires databases, generates secrets, includes typed secrets and skips deferred rows", () => {
    const services = proposeServices(state());
    const rows = proposeEnv(services, {
      projectSlug: "storefront",
      publishSuffix: "northwind.dev",
    });
    const flagRow = rows.find((r) => r.key === "FEATURE_FLAG");
    const stripeRow = rows.find((r) => r.key === "STRIPE_SECRET_KEY");
    const s = state({ decisions: flagRow ? { [flagRow.id]: "later" } : {} });
    const plan = buildLaunchPlan({
      state: s,
      services,
      envRows: rows,
      secrets: stripeRow ? { [stripeRow.id]: "sk_live_x" } : {},
      random: fixedRandom,
    });
    expect(plan.projectName).toBe("storefront");
    expect(plan.databases).toEqual([
      { name: "postgres", engine: "postgres" },
      { name: "redis", engine: "redis" },
    ]);
    const web = plan.services[0];
    expect(web?.env.DATABASE_URL).toBe("${database:postgres.url}");
    expect(web?.env.STRIPE_SECRET_KEY).toBe("sk_live_x");
    expect(web?.env.SESSION_SECRET).toHaveLength(48);
    expect(web?.env.FEATURE_FLAG).toBeUndefined();
    expect(web?.secrets.sort()).toEqual(["SESSION_SECRET", "STRIPE_SECRET_KEY"]);
    expect(web?.sourceSubdir).toBe("apps/web");
  });
  test("removed services and databases are not launched", () => {
    const services = proposeServices(state());
    const rows = proposeEnv(services, { projectSlug: "s", publishSuffix: null });
    const s = state({ dropped: ["gitr_store:apps/admin", "db:redis"] });
    const plan = buildLaunchPlan({
      state: s,
      services,
      envRows: rows,
      secrets: {},
      random: fixedRandom,
    });
    expect(plan.services.map((x) => x.name)).toEqual(["web", "api"]);
    expect(plan.databases.map((d) => d.name)).toEqual(["postgres"]);
    expect(plan.services[0]?.env.REDIS_URL).toBeUndefined();
    expect(proposeDatabases(rows, s)).toHaveLength(1);
  });
});

test("a corrected database URL replaces the proposed database", () => {
  const services = proposeServices(state());
  const rows = proposeEnv(services, { projectSlug: "s", publishSuffix: null });
  const db = rows.find((r) => r.key === "DATABASE_URL");
  const session = rows.find((r) => r.key === "SESSION_SECRET");
  if (!db || !session) throw new Error("fixture rows missing");
  const s = state({ decisions: { [db.id]: "fixed" }, envValues: { [db.id]: "postgres://ext/db" } });
  const plan = buildLaunchPlan({
    state: s,
    services,
    envRows: rows,
    secrets: { [session.id]: "mine" },
    random: fixedRandom,
  });
  expect(plan.databases.map((d) => d.name)).toEqual(["redis"]);
  expect(plan.services[0]?.env.DATABASE_URL).toBe("postgres://ext/db");
  expect(plan.services[0]?.env.SESSION_SECRET).toBe("mine");
});

test("a secret typed before a reload is open again, not silently settled", () => {
  const services = proposeServices(state());
  const rows = proposeEnv(services, { projectSlug: "s", publishSuffix: null });
  const stripe = rows.find((r) => r.key === "STRIPE_SECRET_KEY");
  if (!stripe) throw new Error("fixture row missing");
  expect(envDecision(state(), { [stripe.id]: "sk_x" }, stripe)).toBe("fixed");
  expect(envDecision(state(), {}, stripe)).toBeUndefined();
  expect(openEnvRows(state(), rows, { [stripe.id]: "sk_x" })).toBe(rows.length - 1);
});

describe("itemStatus", () => {
  const ctx = (page: Parameters<typeof itemStatus>[1]["page"]) => ({
    page,
    state: state(),
    reading: false,
    openServices: 3,
    openEnv: 2,
    laterEnv: 1,
    hasDomain: false,
  });
  test("current section shows its open count", () => {
    expect(itemStatus("services", ctx("services"))).toEqual({ kind: "current", open: 3 });
  });
  test("visited sections are done; a skipped domain reads later", () => {
    expect(itemStatus("server", ctx("services"))).toEqual({ kind: "done", open: 0 });
    expect(itemStatus("domain", ctx("services"))).toEqual({ kind: "done", open: 0, later: true });
    expect(itemStatus("env", ctx("project"))).toEqual({ kind: "done", open: 1 });
  });
  test("unreached proposals are locked", () => {
    expect(itemStatus("project", ctx("repos"))).toEqual({ kind: "locked" });
    expect(itemStatus("domain", ctx("repos"))).toEqual({ kind: "pending", reading: false });
  });
});
