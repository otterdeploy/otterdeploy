/**
 * Against a migrated Postgres: `user:` goes from the compose file to the
 * runtime, on create and on every redeploy, and whatever else the file asks
 * for in vain is said on save, on redeploy and in the deploy log.
 */
import { call } from "@orpc/server";
import { db } from "@otterdeploy/db";
import {
  composeResource,
  deployment,
  deploymentLog,
  serviceResource,
} from "@otterdeploy/db/schema";
import { desc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const world = vi.hoisted((): { users: Array<string | null | undefined> } => ({ users: [] }));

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
  const roll = async (spec: { serviceName: string; user?: string | null }) => {
    world.users.push(spec.user);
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
const { setDockerSocketGrant } = await import("../queries");
const { getServiceRecord } = await import("../../service/queries/service");
const { readServiceConfig, restoreServiceConfig } = await import("../../service/config-snapshot");
const { cloneResources } = await import("../../project/clone/handler");
const { log, seedTenantProject } = await import("./stack-env-seed");

const file = (...lines: string[]) =>
  ["services:", "  web:", "    image: app:1", ...lines.map((l) => `    ${l}`), ""].join("\n");

async function stack(composeContent: string) {
  const tenant = await seedTenantProject("user");
  const { projectId, organizationId } = tenant;
  const created = await createComposeResource({
    input: {
      projectId,
      name: "app",
      source: "inline",
      composeContent,
      variables: [{ key: "RUN_AS", value: "1234" }],
      exposed: [],
      deploy: true,
    },
    organizationId,
    log: log(),
  });
  const { resourceId } = created.unwrap();
  const context = createKeyContext(organizationId, null);
  if (context.apiKey) context.apiKey.permissions = { service: ["update", "deploy", "create"] };
  const ref = { projectId, resourceId };
  return {
    projectId,
    organizationId,
    resourceId,
    save: (content: string) =>
      call(composeRouter.updateContent, { ...ref, composeContent: content }, { context }),
    redeploy: () => call(composeRouter.redeploy, ref, { context }),
    async child() {
      const [row] = await db
        .select({ id: serviceResource.resourceId, user: serviceResource.containerUser })
        .from(serviceResource)
        .where(eq(serviceResource.stackId, resourceId));
      if (!row) throw new Error("the stack has no service");
      return row;
    },
    async lastDeployLog() {
      const [last] = await db
        .select({ id: deployment.id })
        .from(deployment)
        .where(eq(deployment.resourceId, resourceId))
        .orderBy(desc(deployment.createdAt))
        .limit(1);
      if (!last) throw new Error("the stack was never deployed");
      const lines = await db
        .select({ line: deploymentLog.line })
        .from(deploymentLog)
        .where(eq(deploymentLog.deploymentId, last.id));
      return lines.map((row) => row.line).join("\n");
    },
  };
}

beforeEach(() => {
  world.users = [];
});

describe("user", () => {
  it("reaches the runtime on create, follows the file, and goes back to the image's own", async () => {
    const app = await stack(file('user: "0:0"'));
    expect(world.users).toEqual(["0:0"]);

    await app.save(file("user: ${RUN_AS}:${RUN_AS}"));
    await app.redeploy();
    await vi.waitFor(() => expect(world.users).toEqual(["0:0", "1234:1234"]));

    await app.save(file());
    await app.redeploy();
    await vi.waitFor(() => expect(world.users).toEqual(["0:0", "1234:1234", null]));
  });

  it("a user made of variables without a value is the image's own", async () => {
    await stack(file("user: ${NO_UID}:${NO_GID}"));
    expect(world.users).toEqual([null]);
  });

  it("a rollback and a clone have it as well", async () => {
    const app = await stack(file("user: root"));
    const { id } = await app.child();
    const before = await readServiceConfig(id);
    if (!before) throw new Error("no config");
    await db
      .update(serviceResource)
      .set({ containerUser: "1000" })
      .where(eq(serviceResource.resourceId, id));
    // A snapshot from before `user` was recorded leaves it alone.
    await restoreServiceConfig(id, { ...before, user: undefined });
    expect((await app.child()).user).toBe("1000");
    await restoreServiceConfig(id, before);
    expect((await app.child()).user).toBe("root");

    const cloned = await cloneResources(
      { projectId: app.projectId, organizationId: app.organizationId, resourceIds: [id] },
      log(),
    );
    const copy = cloned.unwrap().created[0];
    if (!copy) throw new Error("nothing was cloned");
    const record = await getServiceRecord(app.projectId, copy.resourceId);
    expect(record?.service.containerUser).toBe("root");
  });
});

describe("what the file asks for in vain", () => {
  const IGNORED = 'service "web": not supported and ignored: `shm_size`, `cap_add`';

  it("is said on save, on redeploy and in the deploy log", async () => {
    const app = await stack(file());
    const saved = await app.save(
      file("shm_size: 1gb", "cap_add: [NET_ADMIN]", 'volumes: ["./conf:/conf"]'),
    );
    const warnings = [IGNORED, expect.stringContaining("`./conf` is not mounted")];
    expect(saved.warnings).toEqual(warnings);

    expect((await app.redeploy()).warnings).toEqual(warnings);
    await vi.waitFor(async () =>
      expect(await app.lastDeployLog()).toContain(`Warning: ${IGNORED}`),
    );
  });

  it("does not ask for a grant this stack already has", async () => {
    const app = await stack(file());
    const socket = file('volumes: ["/var/run/docker.sock:/var/run/docker.sock"]');
    expect((await app.save(socket)).warnings).toEqual([
      expect.stringContaining("mounted only after an installation administrator"),
    ]);
    await setDockerSocketGrant({ resourceId: app.resourceId, granted: true, userId: null });
    expect((await app.save(socket)).warnings).toEqual([]);
  });
});
