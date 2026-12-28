/**
 * Against a migrated Postgres: redeploying a stack.
 *
 * A stack got a healthcheck that could never pass. The redeploy that corrected
 * it waited behind the failing one, ran into the 120 s request limit and was
 * sent again, and every repeat later rolled the healthy service once more.
 *
 * The runtime is a stand-in that waits the way a driver does: until the version
 * is ready, or its signal lets it go.
 */
import type { OrganizationId } from "@otterdeploy/shared/id";

import { createProcedureClient } from "@orpc/server";
import { db } from "@otterdeploy/db";
import {
  composeChildEnv,
  composeResource,
  deployment,
  project,
  serviceResource,
} from "@otterdeploy/db/schema";
import { asc, eq } from "drizzle-orm";
import { createRequestLogger } from "evlog";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Context } from "../../../context";
import type { RolloutControl } from "../../../swarm/rollout-control";

interface World {
  /** The `VERSION` of every write, in order. */
  writes: string[];
  /** Versions that never become ready. */
  stuck: Set<string>;
  /** The variables of the last write. */
  env: Record<string, string>;
}
const world = vi.hoisted((): World => ({ writes: [], stuck: new Set(), env: {} }));

vi.mock("../../../authz/org-member", () => ({ isOrgMember: vi.fn(async () => true) }));
vi.mock("@otterdeploy/auth", () => ({
  auth: { api: { hasPermission: vi.fn(async () => ({ success: true })) } },
}));
vi.mock("../../service/image-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../service/image-access")>();
  type Apply = Parameters<typeof actual.applySpec>;
  return {
    ...actual,
    // No registry is asked about the image.
    applySpec: async (spec: Apply[0], opts: Apply[1]) => ({
      runtime: await opts.apply(spec),
      reachedRuntime: true,
    }),
  };
});
vi.mock("../../../runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../runtime")>();
  const roll = async (
    spec: { serviceName: string; command?: string[] | null; env: Record<string, string> },
    _log?: unknown,
    control: RolloutControl = {},
  ) => {
    const version = spec.command?.[0] ?? "";
    world.writes.push(version);
    world.env = spec.env;
    const { signal } = control;
    if (world.stuck.has(version)) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    return {
      serviceId: "s",
      serviceName: spec.serviceName,
      networkName: "n",
      status: "running",
      health: null,
      undecided: world.stuck.has(version),
    };
  };
  return { ...actual, runtime: () => ({ ...actual.runtime(), provision: roll, update: roll }) };
});

const { seedOrganization, seedProject } = await import("../../../__tests__/postgres-seed");
const { createComposeResource } = await import("../create");
const { composeRouter } = await import("../index");
const { deleteServiceEnvVar, upsertServiceEnvVar } = await import("../../service/queries");
const { upsertStackEnvVar } = await import("../stack-env");

const log = () => createRequestLogger({ method: "TEST", path: "/compose" });

function contextFor(organizationId: OrganizationId): Context {
  const actor = {
    kind: "session" as const,
    headers: new Headers(),
    user: { id: "usr_caller", email: "c@org.test", isInstallAdmin: false, twoFactorEnabled: true },
    session: { activeOrganizationId: organizationId },
  };
  return {
    actor,
    session: actor,
    apiKey: null,
    apiKeyRateLimited: null,
    activeOrganizationId: organizationId,
    headers: new Headers(),
    log: log(),
    broadcast: vi.fn(),
  };
}

const file = (version: string, services = ["web"]) =>
  `services:\n${services
    .map((name) => `  ${name}:\n    image: app:1\n    command: ["${version}"]\n`)
    .join("")}`;

async function stack(services?: string[], content = file("v1", services)) {
  const organizationId = await seedOrganization("redeploy");
  const { projectId } = await seedProject(organizationId);
  const created = await createComposeResource({
    input: {
      projectId,
      name: "app",
      source: "inline",
      composeContent: content,
      variables: [],
      exposed: [],
      deploy: true,
    },
    organizationId,
    log: log(),
  });
  const { resourceId } = created.unwrap();
  world.writes = [];
  const redeploy = createProcedureClient(composeRouter.redeploy, {
    context: contextFor(organizationId),
  });
  const saveRaw = (composeContent: string) =>
    db
      .update(composeResource)
      .set({ composeContent })
      .where(eq(composeResource.resourceId, resourceId));
  return {
    save: (version: string) => saveRaw(file(version, services)),
    saveRaw,
    resourceId,
    projectId,
    redeploy: (actionId?: string) => redeploy({ projectId, resourceId, actionId }),
    async deploys() {
      const [service] = await db
        .select({ id: serviceResource.resourceId })
        .from(serviceResource)
        .where(eq(serviceResource.stackId, resourceId));
      const statuses = async (id: typeof resourceId) =>
        (
          await db
            .select({ status: deployment.status })
            .from(deployment)
            .where(eq(deployment.resourceId, id))
            .orderBy(asc(deployment.createdAt))
        ).map((row) => row.status);
      if (!service) throw new Error("the stack has no service");
      return { stack: await statuses(resourceId), service: await statuses(service.id) };
    },
  };
}

beforeEach(() => {
  world.writes = [];
  world.stuck = new Set();
});

const deploying = expect.objectContaining({ ok: true, error: null, status: "deploying" });

it("a corrected redeploy takes over from the one that never gets ready", async () => {
  const app = await stack();
  world.stuck.add("bad");
  await app.save("bad");
  expect(await app.redeploy()).toEqual(deploying);
  await vi.waitFor(() => expect(world.writes).toEqual(["bad"]));

  await app.save("good");
  expect(await app.redeploy()).toEqual(deploying);
  await vi.waitFor(async () =>
    expect(await app.deploys()).toEqual({
      // The older one neither ran nor failed.
      stack: ["running", "cancelled", "running"],
      service: ["running", "cancelled", "running"],
    }),
  );
  expect(world.writes).toEqual(["bad", "good"]);
});

it("the same request again does nothing, during the roll and long after", async () => {
  const app = await stack();
  await app.save("v2");
  const answers = await Promise.all([
    app.redeploy("click-1"),
    app.redeploy("click-1"),
    app.redeploy("click-1"),
  ]);
  expect(answers).toEqual([deploying, deploying, deploying]);
  await vi.waitFor(async () => expect((await app.deploys()).stack.at(-1)).toBe("running"));
  await app.redeploy("click-1");
  expect(world.writes).toEqual(["v2"]);
  expect((await app.deploys()).stack).toHaveLength(2);

  await app.redeploy("click-2");
  await vi.waitFor(() => expect(world.writes).toEqual(["v2", "v2"]));
});

it("a redeploy of what is being rolled out already is left to that roll", async () => {
  const app = await stack();
  world.stuck.add("slow");
  await app.save("slow");
  await app.redeploy();
  await vi.waitFor(() => expect(world.writes).toEqual(["slow"]));
  expect(await app.redeploy()).toEqual(deploying);
  expect((await app.deploys()).stack).toEqual(["running", "pending"]);
  expect(world.writes).toEqual(["slow"]);
  // Let it go, so no roll outlives the test.
  await app.save("v3");
  await app.redeploy();
  await vi.waitFor(() => expect(world.writes).toEqual(["slow", "v3"]));
});

it("an overtaken redeploy starts no further service", async () => {
  // Four roll at a time, so two are still waiting for their turn.
  const services = ["a", "b", "c", "d", "e", "f"];
  const app = await stack(services);
  world.stuck.add("bad");
  await app.save("bad");
  await app.redeploy();
  await vi.waitFor(() => expect(world.writes).toHaveLength(4));
  await app.save("good");
  await app.redeploy();
  await vi.waitFor(() => expect(world.writes).toHaveLength(4 + services.length));
  expect(world.writes.filter((version) => version === "bad")).toHaveLength(4);
});

it("a file that cannot be deployed is refused in the answer, and may be sent again", async () => {
  const app = await stack();
  await app.save("v2");
  await app.saveRaw("services: [");
  expect(await app.redeploy("click-1")).toMatchObject({ ok: false, status: "failed" });
  await app.save("v2");
  expect(await app.redeploy("click-1")).toEqual(deploying);
  await vi.waitFor(() => expect(world.writes).toEqual(["v2"]));
});

describe("a service's variables", () => {
  /** `web` with these variables; a new command each time, so every redeploy
   *  shows up as a write of its own. */
  let edition = 0;
  const withEnv = (env: Record<string, string>) => {
    edition += 1;
    const lines = Object.entries(env).map(([key, value]) => `      ${key}: "${value}"\n`);
    return (
      `services:\n  web:\n    image: app:1\n    command: ["e${edition}"]\n` +
      `    environment:\n${lines.join("")}`
    );
  };

  async function appWith(env: Record<string, string>) {
    const app = await stack(undefined, withEnv(env));
    const [web] = await db
      .select({ id: serviceResource.resourceId })
      .from(serviceResource)
      .where(eq(serviceResource.stackId, app.resourceId));
    if (!web) throw new Error("the stack has no service");
    return {
      ...app,
      web: web.id,
      /** Save this file, redeploy, and wait for the write. */
      async redeployWith(next: Record<string, string>) {
        await app.saveRaw(withEnv(next));
        const answer = await app.redeploy();
        await vi.waitFor(() => expect(world.writes.at(-1)).toBe(`e${edition}`));
        return { env: world.env, warnings: answer.warnings };
      },
    };
  }

  it("follow the file while nobody changed them on the service", async () => {
    const app = await appWith({ LEVEL: "info", OLD: "1" });
    expect(await app.redeployWith({ LEVEL: "debug", NEW: "2" })).toEqual({
      env: { LEVEL: "debug", NEW: "2" },
      warnings: [],
    });
    expect((await app.redeployWith({ LEVEL: "warn" })).env).toEqual({ LEVEL: "warn" });
  });

  it("stay the operator's once changed or deleted, and the answer says so", async () => {
    const app = await appWith({ LEVEL: "info", GONE: "1", PLAIN: "1" });
    await upsertServiceEnvVar({ serviceResourceId: app.web, key: "LEVEL", value: "s3cret" });
    await deleteServiceEnvVar({ serviceResourceId: app.web, key: "GONE" });
    const { env, warnings } = await app.redeployWith({ LEVEL: "debug", GONE: "2", PLAIN: "2" });
    expect(env).toEqual({ LEVEL: "s3cret", PLAIN: "2" });
    expect(warnings).toHaveLength(1);
    expect(warnings?.[0]).toContain("web keeps its own LEVEL, GONE");
    expect(warnings?.[0]).not.toContain("s3cret");
    // Said once; the next redeploy changes nothing about them.
    const again = await app.redeployWith({ LEVEL: "debug", GONE: "2", PLAIN: "2" });
    expect(again).toEqual({ env, warnings: [] });
  });

  it("follow a changed stack variable, too", async () => {
    const app = await appWith({ URL: "https://${HOST:-one}" });
    await upsertStackEnvVar({
      stackResourceId: app.resourceId,
      key: "HOST",
      value: "two",
      isSecret: false,
    });
    expect((await app.redeployWith({ URL: "https://${HOST:-one}" })).env).toEqual({
      URL: "https://two",
    });
  });

  it("are mirrored in a manifest that has them", async () => {
    const app = await appWith({ LEVEL: "info" });
    const web = (env: Record<string, string>) => ({
      composes: {
        app: { source: "inline", content: "services: {}\n", services: { web: { env } } },
      },
    });
    const [row] = await db.select().from(project).where(eq(project.id, app.projectId));
    await db
      .update(project)
      .set({ manifest: { project: row?.slug, ...web({ LEVEL: "info" }) } })
      .where(eq(project.id, app.projectId));
    await app.redeployWith({ LEVEL: "debug" });
    const [after] = await db.select().from(project).where(eq(project.id, app.projectId));
    expect(after?.manifest).toMatchObject(web({ LEVEL: "debug" }));
  });

  it("of a service from before this was recorded follow as far as can be told", async () => {
    const app = await appWith({ LEVEL: "info", MINE: "1" });
    await upsertServiceEnvVar({ serviceResourceId: app.web, key: "MINE", value: "custom" });
    await db.delete(composeChildEnv).where(eq(composeChildEnv.serviceResourceId, app.web));
    const { env, warnings } = await app.redeployWith({ LEVEL: "debug", MINE: "2", NEW: "3" });
    expect(env).toEqual({ LEVEL: "debug", MINE: "custom", NEW: "3" });
    expect(warnings?.[0]).toContain("web keeps its own MINE");
  });
});
