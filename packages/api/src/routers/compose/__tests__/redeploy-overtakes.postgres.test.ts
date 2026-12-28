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
import { composeResource, deployment, serviceResource } from "@otterdeploy/db/schema";
import { asc, eq } from "drizzle-orm";
import { createRequestLogger } from "evlog";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import type { Context } from "../../../context";
import type { RolloutControl } from "../../../swarm/rollout-control";

interface World {
  /** The `VERSION` of every write, in order. */
  writes: string[];
  /** Versions that never become ready. */
  stuck: Set<string>;
}
const world = vi.hoisted((): World => ({ writes: [], stuck: new Set() }));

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
    spec: { serviceName: string; command?: string[] | null },
    _log?: unknown,
    control: RolloutControl = {},
  ) => {
    const version = spec.command?.[0] ?? "";
    world.writes.push(version);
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

async function stack(services?: string[]) {
  const organizationId = await seedOrganization("redeploy");
  const { projectId } = await seedProject(organizationId);
  const created = await createComposeResource({
    input: {
      projectId,
      name: "app",
      source: "inline",
      composeContent: file("v1", services),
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

const deploying = { ok: true, error: null, status: "deploying" };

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
