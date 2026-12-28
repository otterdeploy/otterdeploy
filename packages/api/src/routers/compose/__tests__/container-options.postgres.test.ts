/**
 * Against a migrated Postgres: a compose file's container keys reach the
 * runtime, a capability only while the stack is allowed it, and `hostname`
 * never on a service that already ran under another name.
 */
import type { ContainerOptions } from "@otterdeploy/shared/container-options";

import { call } from "@orpc/server";
import { db } from "@otterdeploy/db";
import { serviceResource } from "@otterdeploy/db/schema";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Sent = ContainerOptions | null | undefined;
const world = vi.hoisted((): { sent: Sent[] } => ({ sent: [] }));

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
  const roll = async (spec: { serviceName: string; options?: Sent }) => {
    world.sent.push(spec.options);
    return {
      serviceId: "s",
      serviceName: spec.serviceName,
      networkName: "n",
      status: "running",
      health: null,
    };
  };
  return { ...actual, runtime: () => ({ ...actual.runtime(), provision: roll, update: roll }) };
});

const { createKeyContext } = await import("../../../__tests__/postgres-actors");
const { createComposeResource } = await import("../create");
const { composeRouter } = await import("../index");
const { setCapabilityGrant } = await import("../grants");
const { readServiceConfig, restoreServiceConfig } = await import("../../service/config-snapshot");
const { log, seedTenantProject } = await import("./stack-env-seed");

const file = (...lines: string[]) =>
  ["services:", "  web:", "    image: app:1", ...lines.map((l) => `    ${l}`), ""].join("\n");

async function stack(composeContent: string) {
  const { projectId, organizationId } = await seedTenantProject("options");
  const created = await createComposeResource({
    input: {
      projectId,
      name: "app",
      source: "inline",
      composeContent,
      variables: [{ key: "SHM", value: "1g" }],
      exposed: [],
      deploy: true,
    },
    organizationId,
    log: log(),
  });
  const { resourceId } = created.unwrap();
  const context = createKeyContext(organizationId, null);
  if (context.apiKey) {
    context.apiKey.permissions = { service: ["read", "update", "deploy", "create"] };
  }
  const ref = { projectId, resourceId };
  const ofStack = eq(serviceResource.stackId, resourceId);
  return {
    resourceId,
    get: () => call(composeRouter.get, ref, { context }),
    save: (content: string) =>
      call(composeRouter.updateContent, { ...ref, composeContent: content }, { context }),
    /** Redeploys, and answers what the runtime then got. */
    async redeploy() {
      const before = world.sent.length;
      const { warnings } = await call(composeRouter.redeploy, ref, { context });
      await vi.waitFor(() => expect(world.sent).toHaveLength(before + 1));
      return { warnings, sent: world.sent.at(-1) };
    },
    /** As the row of a service last deployed by an older version. */
    async forgetOptions() {
      await db.update(serviceResource).set({ containerOptions: null }).where(ofStack);
    },
    async child() {
      const [row] = await db.select().from(serviceResource).where(ofStack);
      if (!row) throw new Error("the stack has no service");
      return row;
    },
  };
}

beforeEach(() => {
  world.sent = [];
});

describe("container keys", () => {
  it("reach the runtime with their variables, and follow the file", async () => {
    const app = await stack(file("shm_size: ${SHM}", "init: true", "hostname: broker"));
    expect(world.sent).toEqual([{ shmSizeBytes: 1024 ** 3, init: true, hostname: "broker" }]);

    await app.save(file("ulimits: { nofile: 9 }"));
    const { sent } = await app.redeploy();
    expect(sent).toEqual({ ulimits: [{ name: "nofile", soft: 9, hard: 9 }] });
  });

  it("a rollback brings them back, one from before they were recorded leaves them", async () => {
    const app = await stack(file("init: true"));
    const { resourceId } = await app.child();
    const before = await readServiceConfig(resourceId);
    if (!before) throw new Error("no config");
    await db
      .update(serviceResource)
      .set({ containerOptions: { shmSizeBytes: 1 } })
      .where(eq(serviceResource.resourceId, resourceId));
    await restoreServiceConfig(resourceId, { ...before, containerOptions: undefined });
    expect((await app.child()).containerOptions).toEqual({ shmSizeBytes: 1 });
    await restoreServiceConfig(resourceId, before);
    expect((await app.child()).containerOptions).toEqual({ init: true });
  });
});

describe("cap_add", () => {
  it("is deployed only while the stack is allowed it, by name", async () => {
    const app = await stack(file("cap_add: [KILL, NET_ADMIN, SYS_ADMIN]"));
    expect(world.sent).toEqual([{ capAdd: ["KILL"] }]);
    const notice = (cap: string): unknown =>
      expect.stringContaining(`\`cap_add: ${cap}\` is left out`);
    expect((await app.get()).warnings).toEqual([notice("NET_ADMIN"), notice("SYS_ADMIN")]);

    const { resourceId } = app;
    await setCapabilityGrant({ resourceId, capabilities: ["NET_ADMIN"], userId: null });
    expect(await app.redeploy()).toEqual({
      warnings: [notice("SYS_ADMIN")],
      sent: { capAdd: ["KILL", "NET_ADMIN"] },
    });

    await setCapabilityGrant({ resourceId, capabilities: [], userId: null });
    expect((await app.redeploy()).sent).toEqual({ capAdd: ["KILL"] });
  });
});

describe("hostname on a service that ran before the key was honoured", () => {
  const held = [expect.stringContaining("`hostname: broker` is not applied, because")];

  it("is held back on every redeploy, and said", async () => {
    const app = await stack(file("hostname: broker"));
    await app.forgetOptions();
    expect((await app.get()).warnings).toEqual(held);
    for (const _ of [1, 2]) {
      const { warnings, sent } = await app.redeploy();
      expect(warnings).toEqual(held);
      expect(sent).toEqual({ hostnameNotApplied: "broker" });
    }
  });

  it("is applied once someone decides so: another name, or removed and added again", async () => {
    const app = await stack(file("hostname: broker"));
    await app.forgetOptions();
    await app.redeploy();
    await app.save(file("hostname: other"));
    expect(await app.redeploy()).toEqual({ warnings: [], sent: { hostname: "other" } });

    await app.forgetOptions();
    await app.save(file());
    await app.redeploy();
    await app.save(file("hostname: broker"));
    expect(await app.redeploy()).toEqual({ warnings: [], sent: { hostname: "broker" } });
  });
});
