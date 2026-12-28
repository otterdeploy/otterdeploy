/**
 * Against a migrated Postgres: a rollout whose image the registry refuses.
 *
 * The node reported "error from registry: unauthorized" after the rollout had
 * begun, naming neither the image nor the login. The registry is asked first
 * now. What it must never do is stop a deploy that would have worked.
 */
import type { ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { containerRegistry } from "@otterdeploy/db/schema/build";
import { deployment, serviceResource } from "@otterdeploy/db/schema/project";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface World {
  access: string;
  /** What a request without a login gets, when it differs. */
  anonymous: string | null;
  /** Whether the last rollout carried a login. */
  pulledWithLogin: boolean;
  probed: { image: string; username: string | null }[];
  rolled: number;
  outcome: { status: string; errorMessage?: string };
  app: { username: string; password: string } | null;
}

const world = vi.hoisted((): World => ({
  access: "refused",
  anonymous: null,
  pulledWithLogin: false,
  probed: [],
  rolled: 0,
  outcome: { status: "running" },
  app: null,
}));

vi.mock("../../registry/image-probe", () => ({
  probeImage: async (image: string, auth: { username: string } | null) => {
    world.probed.push({ image, username: auth?.username ?? null });
    return (auth === null && world.anonymous) || world.access;
  },
}));
vi.mock("../../../git/ghcr-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../git/ghcr-auth")>()),
  deriveGhcrCredential: async () => world.app,
}));
vi.mock("../../../runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../runtime")>();
  const driver = {
    ...actual.runtime(),
    update: async (spec: { serviceName: string; registryAuth?: unknown }) => {
      world.rolled += 1;
      world.pulledWithLogin = Boolean(spec.registryAuth);
      return {
        serviceId: "s",
        serviceName: spec.serviceName,
        networkName: "n",
        health: null,
        ...world.outcome,
      };
    },
  };
  return { ...actual, runtime: () => driver };
});

const { seedOrganization, seedProject, seedService, uniq } =
  await import("../../../__tests__/postgres-seed");
const { encryptForDomain } = await import("../../../lib/crypto");
const { redeployOne } = await import("../redeploy");

const SECRET = "never-shown-anywhere";

async function seed(image: string) {
  const organizationId = await seedOrganization("image-access");
  const project = await seedProject(organizationId);
  const { resourceId } = await seedService({
    projectId: project.projectId,
    environmentId: project.mainEnvironmentId,
    name: `web-${uniq()}`,
  });
  await db.update(serviceResource).set({ image }).where(eq(serviceResource.resourceId, resourceId));
  const roll = async () =>
    (await redeployOne(project.projectId, resourceId, project.slug)).unwrap();
  return { organizationId, resourceId, roll };
}

const ran = (resourceId: ResourceId, image: string) =>
  db
    .insert(deployment)
    .values({ resourceId, image, reason: "create", status: "superseded", snapshot: {} });

beforeEach(() => {
  Object.assign(world, {
    access: "refused",
    anonymous: null,
    probed: [],
    rolled: 0,
    outcome: { status: "running" },
    app: { username: "x-access-token", password: SECRET },
  });
});

describe("an image the registry refuses", () => {
  it("stops the rollout before it starts and says what to do", async () => {
    const service = await seed("ghcr.io/acme/web:2");
    await ran(service.resourceId, "ghcr.io/acme/web:1");
    const result = await service.roll();
    expect(world.rolled).toBe(0);
    // The version that was serving was never touched.
    expect(result).toMatchObject({ status: "error", rolledBack: true });
    expect(result.errorMessage).toContain(
      "ghcr.io refused to let Otterdeploy read ghcr.io/acme/web:2",
    );
    expect(result.errorMessage).toContain("the workspace's GitHub App");
    expect(result.errorMessage).toContain("read:packages");
    expect(result.errorMessage).not.toContain(SECRET);
  });

  it("names the stored login it was tried with", async () => {
    const service = await seed("ghcr.io/acme/web:2");
    await db.insert(containerRegistry).values({
      organizationId: service.organizationId,
      displayName: "CI bot",
      host: "ghcr.io",
      username: "acme-ci",
      encryptedPassword: await encryptForDomain(SECRET, "registry-creds"),
      authType: "password",
    });
    const { errorMessage } = await service.roll();
    expect(world.probed).toEqual([{ image: "ghcr.io/acme/web:2", username: "acme-ci" }]);
    expect(errorMessage).toContain('the stored login "CI bot" (acme-ci)');
    expect(errorMessage).not.toContain(SECRET);
  });
});

describe("a rollout that may still work goes ahead", () => {
  it("without the App's login, when only that login is refused a public image", async () => {
    world.anonymous = "readable";
    const service = await seed("ghcr.io/acme/public:2");
    expect((await service.roll()).status).toBe("running");
    expect(world.pulledWithLogin).toBe(false);
  });

  it("when the service ran this image before: its node may have it", async () => {
    const service = await seed("ghcr.io/acme/web:1");
    await ran(service.resourceId, "ghcr.io/acme/web:1");
    expect((await service.roll()).status).toBe("running");
    expect(world.probed).toEqual([]);
  });

  it("when the registry could not be asked", async () => {
    world.access = "unknown";
    const service = await seed("registry.internal.test/web:1");
    expect((await service.roll()).status).toBe("running");
  });

  it("when it scales to zero: a pause pulls nothing", async () => {
    const service = await seed("ghcr.io/acme/web:2");
    await db
      .update(serviceResource)
      .set({ replicas: 0 })
      .where(eq(serviceResource.resourceId, service.resourceId));
    await service.roll();
    expect(world.rolled).toBe(1);
    expect(world.probed).toEqual([]);
  });

  it("when the image was built here and is in no registry", async () => {
    const service = await seed("otterdeploy-local/web:1");
    expect((await service.roll()).status).toBe("running");
    expect(world.probed).toEqual([]);
  });
});

it("a pull the node is refused later is explained the same way", async () => {
  world.access = "unknown";
  world.outcome = { status: "error", errorMessage: "error from registry: unauthorized" };
  const service = await seed("ghcr.io/acme/web:2");
  const { errorMessage } = await service.roll();
  expect(errorMessage).toContain("ghcr.io/acme/web:2 with the workspace's GitHub App");
  expect(errorMessage).toContain("(error from registry: unauthorized)");

  world.outcome = { status: "error", errorMessage: "nothing accepted a connection on port 3000" };
  expect((await service.roll()).errorMessage).toBe("nothing accepted a connection on port 3000");
});
