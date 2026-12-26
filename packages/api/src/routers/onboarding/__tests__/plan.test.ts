import { describe, expect, test } from "vite-plus/test";

import type { LaunchInput } from "../contract";

import { buildLaunchManifest, toProjectSlug } from "../plan";

const web = {
  name: "web",
  repo: "northwind/storefront",
  branch: "main",
  sourceSubdir: "apps/web",
  builder: "auto",
  dockerfilePath: null,
  port: 3000,
  watchPatterns: ["apps/web/**", "packages/ui/**"],
  env: { DATABASE_URL: "${database:postgres.url}", STRIPE_SECRET_KEY: "sk_test_1" },
  secrets: ["STRIPE_SECRET_KEY", "NOT_IN_ENV"],
} satisfies LaunchInput["services"][number];

const plan = (over: Partial<LaunchInput> = {}): LaunchInput => ({
  projectName: "Storefront",
  services: [web],
  databases: [{ name: "postgres", engine: "postgres" }],
  ...over,
});

describe("toProjectSlug", () => {
  test("lowercases and dashes the name", () => {
    expect(toProjectSlug("Northwind Storefront!")).toBe("northwind-storefront");
  });
  test("pads a name too short to be a slug", () => {
    expect(toProjectSlug("x")).toBe("project-x");
    expect(toProjectSlug("!!")).toBe("project");
  });
});

describe("buildLaunchManifest", () => {
  test("maps a monorepo app to a git service with its subdir, port and watch patterns", () => {
    const manifest = buildLaunchManifest("storefront", plan());
    expect(manifest.isOk()).toBe(true);
    const svc = manifest.unwrap().services.web;
    expect(svc).toMatchObject({
      source: "git",
      repo: "northwind/storefront",
      branch: "main",
      sourceSubdir: "apps/web",
      build: { builder: "auto", watchPatterns: ["apps/web/**", "packages/ui/**"] },
      ports: [{ container: 3000, appProtocol: "http", primary: true }],
    });
    expect(manifest.unwrap().databases.postgres).toMatchObject({ engine: "postgres" });
  });

  test("keeps only secrets that are actually in env", () => {
    const svc = buildLaunchManifest("storefront", plan()).unwrap().services.web;
    expect(svc && "secrets" in svc ? svc.secrets : null).toEqual(["STRIPE_SECRET_KEY"]);
  });

  test("a Dockerfile service carries its path and publishes nothing without a port", () => {
    const api = {
      ...web,
      name: "api",
      repo: "northwind/api",
      sourceSubdir: null,
      builder: "dockerfile",
      dockerfilePath: "Dockerfile",
      port: null,
      watchPatterns: [],
      env: {},
      secrets: [],
    } satisfies LaunchInput["services"][number];
    const svc = buildLaunchManifest("storefront", plan({ services: [api] })).unwrap().services.api;
    expect(svc).toMatchObject({ build: { builder: "dockerfile", dockerfilePath: "Dockerfile" } });
    expect(svc && "ports" in svc ? svc.ports : undefined).toBeUndefined();
  });

  test("refuses two resources with one name", () => {
    const result = buildLaunchManifest(
      "storefront",
      plan({ databases: [{ name: "web", engine: "redis" }] }),
    );
    expect(result.isErr()).toBe(true);
  });

  test("refuses a slug the manifest grammar rejects", () => {
    expect(buildLaunchManifest("X", plan()).isErr()).toBe(true);
  });
});
