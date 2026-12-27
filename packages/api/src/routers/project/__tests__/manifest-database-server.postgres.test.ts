/**
 * Against a migrated Postgres: where a manifest puts a database on a cluster.
 *
 * A manifest database named no machine, so on a cluster the scheduler chose
 * one, and the volume stayed there. Two tenants' workloads on two workers was
 * enough for one tenant's database to land on the other's machine, and a later
 * reschedule started it empty somewhere else.
 *
 * Drives `applyManifest` with the real query modules. The swarm is a stand-in
 * with three nodes; the runtime records what each engine was started with.
 */
import type { OrganizationId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { project, resource } from "@otterdeploy/db/schema/project";
import { server } from "@otterdeploy/db/schema/server";
import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import { createRequestLogger } from "evlog";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const cluster = vi.hoisted(() => ({
  /** Hostnames of nodes that take no workloads. */
  drained: new Array<string>(),
  /** Node each service's task runs on, by service name. */
  tasks: new Map<string, string>(),
  provisioned: new Array<{ serviceName: string; placementNodeId?: string | null }>(),
  rolled: new Array<string>(),
  pinnedInPlace: new Array<string>(),
}));

vi.mock("@otterdeploy/docker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@otterdeploy/docker")>();
  const fake = {
    destroy: () => undefined,
    nodes: {
      list: async () =>
        Result.ok(
          ["w1", "w2", "cp"].map((hostname) => ({
            ID: `node${hostname}`,
            Description: { Hostname: hostname },
            Status: { State: "ready" },
            Spec: { Availability: cluster.drained.includes(hostname) ? "drain" : "active" },
          })),
        ),
    },
    tasks: {
      list: async (options: { filters: { service: string[] } }) =>
        Result.ok([
          {
            NodeID: cluster.tasks.get(options.filters.service[0] ?? ""),
            Status: { State: "running" },
          },
        ]),
    },
    services: {
      getService: (name: string) => ({
        inspect: async () => Result.ok({ Version: { Index: 1 }, Spec: { Name: name } }),
        update: async () => {
          cluster.pinnedInPlace.push(name);
          return Result.ok({});
        },
      }),
    },
  };
  return { ...actual, Docker: { fromEnv: () => fake } };
});

vi.mock("../../../runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../runtime")>();
  const running = { status: "running" as const, health: null };
  const driver = {
    ...actual.runtime(),
    provisionDatabase: async (spec: { serviceName: string; placementNodeId?: string | null }) => {
      cluster.provisioned.push(spec);
      cluster.tasks.set(spec.serviceName, spec.placementNodeId ?? "wherever");
      return running;
    },
    updateDatabase: async (spec: { serviceName: string }) => {
      cluster.rolled.push(spec.serviceName);
      return running;
    },
    destroyDatabase: async () => undefined,
    inspectDatabase: async () => running,
  };
  return { ...actual, runtime: () => driver, isSwarmRuntime: () => true };
});

vi.mock("../../../swarm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../swarm")>();
  return {
    ...actual,
    resolveRegistryAuth: async () => null,
    // oxlint-disable-next-line require-yield -- an image that is already present: the pull reports nothing
    streamImagePull: async function* () {
      return;
    },
  };
});

vi.mock("../postgres/boot-logs", () => ({
  // oxlint-disable-next-line require-yield -- a container with no boot output to tail
  tailContainerBootLogs: async function* () {
    return;
  },
}));

vi.mock("../../../caddy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../caddy")>();
  return { ...actual, reconcile: async () => ({ applied: [], skipped: [] }) };
});

vi.mock("../../../lib/escape-hatch", () => ({ writeProjectEscapeHatch: async () => undefined }));

const { seedOrganization, seedProject } = await import("../../../__tests__/postgres-seed");
const { applyManifest } = await import("../manifest-apply");
const { manifestSchema } = await import("../../../stack/manifest");
const { planEnvironmentChanges } = await import("../manifest-plan");
const { cloneResources } = await import("../clone/handler");
const { loadManifest } = await import("../manifest");
const { setDatabasePlacement } = await import("../database-placement");

const log = () => createRequestLogger({ method: "TEST", path: "/manifest/apply" });

async function seedServer(organizationId: OrganizationId, name: string, host: string, os: string) {
  const [row] = await db
    .insert(server)
    .values({ organizationId, name, host, hostname: os, cpuTotal: 2, memTotalGb: 4 })
    .returning({ id: server.id });
  if (!row) throw new Error("server insert returned no row");
  return row.id;
}

/** A project on a cluster of a control plane and two workers. */
async function seedCluster() {
  const organizationId = await seedOrganization("dbserver");
  const seeded = await seedProject(organizationId);
  const ids = {
    controlPlane: await seedServer(organizationId, "localhost", "127.0.0.1", "cp"),
    worker1: await seedServer(organizationId, "worker-1", "10.0.0.7", "w1"),
    worker2: await seedServer(organizationId, "worker-2", "10.0.0.8", "w2"),
  };
  const environmentId = seeded.mainEnvironmentId;
  const parse = (databases: unknown) =>
    manifestSchema.parse({ project: seeded.slug, services: {}, databases });
  return {
    ...seeded,
    ids,
    organizationId,
    apply: (databases: unknown) =>
      applyManifest({
        projectId: seeded.projectId,
        environmentId,
        organizationId,
        manifest: parse(databases),
        log: log(),
      }),
    save: (databases: unknown) =>
      db
        .update(project)
        .set({ manifest: parse(databases) })
        .where(eq(project.id, seeded.projectId)),
    pending: async (databases: unknown) => {
      const planned = await planEnvironmentChanges(
        seeded.projectId,
        { environmentId, isMain: true },
        parse(databases),
      );
      return planned.filter((change) => change.kind !== "no-op");
    },
    row: async (name: string) => {
      const [found] = await db
        .select({ id: resource.id, placementServerId: resource.placementServerId })
        .from(resource)
        .where(and(eq(resource.projectId, seeded.projectId), eq(resource.name, name)));
      return found;
    },
  };
}

beforeEach(() => {
  cluster.drained = [];
  cluster.tasks.clear();
  cluster.provisioned = [];
  cluster.rolled = [];
  cluster.pinnedInPlace = [];
});

describe("a manifest database on a cluster", () => {
  it("starts on the server it names, for every engine", async () => {
    const it_ = await seedCluster();
    const databases = {
      postgres: { engine: "postgres", version: "18", server: "worker-2" },
      redis: { engine: "redis", server: "worker-2" },
      mariadb: { engine: "mariadb", server: "worker-2" },
      mongodb: { engine: "mongodb", server: "worker-2" },
    };
    expect((await it_.apply(databases)).skipped).toEqual([]);
    expect(cluster.provisioned.map((spec) => spec.placementNodeId)).toEqual(
      Array.from({ length: 4 }, () => "nodew2"),
    );
    expect((await it_.row("redis"))?.placementServerId).toBe(it_.ids.worker2);
    // The field round-trips: what was applied is no longer pending.
    expect(await it_.pending(databases)).toEqual([]);
  });

  it("starts on the control plane, pinned there, when it names none", async () => {
    const it_ = await seedCluster();
    const databases = { postgres: { engine: "postgres" } };
    await it_.apply(databases);
    expect(cluster.provisioned[0]?.placementNodeId).toBe("nodecp");
    expect((await it_.row("postgres"))?.placementServerId).toBe(it_.ids.controlPlane);
    expect(await it_.pending(databases)).toEqual([]);
  });

  it("is skipped, with nothing started, when no server can be chosen", async () => {
    const it_ = await seedCluster();
    cluster.drained = ["cp"];
    const unnamed = await it_.apply({ postgres: { engine: "postgres" } });
    expect(unnamed.skipped[0]?.reason).toContain("Choose the server");
    const unknown = await it_.apply({ postgres: { engine: "postgres", server: "nope" } });
    expect(unknown.skipped[0]?.reason).toBe('"nope" is not a server in this organization');
    expect(cluster.provisioned).toEqual([]);
    expect(await it_.row("postgres")).toBeUndefined();
  });

  it("is never moved by a changed `server`", async () => {
    const it_ = await seedCluster();
    await it_.apply({ postgres: { engine: "postgres", server: "worker-1" } });
    const moved = { postgres: { engine: "postgres", server: "worker-2" } };
    expect(await it_.pending(moved)).toMatchObject([
      { details: { fields: { server: { from: "worker-1", to: "worker-2" } } } },
    ]);
    const applied = await it_.apply(moved);
    expect(applied.skipped[0]?.reason).toContain("An apply never moves a database");
    expect((await it_.row("postgres"))?.placementServerId).toBe(it_.ids.worker1);
    expect(cluster.rolled).toEqual([]);
    expect(cluster.pinnedInPlace).toEqual([]);
  });

  it("created unpinned earlier is left alone, then pinned where it runs without a restart", async () => {
    const it_ = await seedCluster();
    await it_.apply({ postgres: { engine: "postgres", server: "worker-1" } });
    // What a database from before this fix looks like.
    await db
      .update(resource)
      .set({ placementServerId: null })
      .where(eq(resource.projectId, it_.projectId));

    await it_.apply({ postgres: { engine: "postgres" } });
    expect((await it_.row("postgres"))?.placementServerId).toBeNull();

    const applied = await it_.apply({ postgres: { engine: "postgres", server: "worker-1" } });
    expect(applied.skipped).toEqual([]);
    expect((await it_.row("postgres"))?.placementServerId).toBe(it_.ids.worker1);
    expect(cluster.pinnedInPlace).toHaveLength(1);
    expect(cluster.rolled).toEqual([]);
  });

  it("moved on purpose, takes the saved manifest with it", async () => {
    const it_ = await seedCluster();
    const databases = { postgres: { engine: "postgres", server: "worker-1" } };
    await it_.apply(databases);
    await it_.save(databases);
    const row = await it_.row("postgres");
    const moved = await setDatabasePlacement(
      {
        projectId: it_.projectId,
        organizationId: it_.organizationId,
        resourceId: row?.id ?? expect.fail("no database"),
        serverId: it_.ids.worker2,
        acknowledgeDataLoss: true,
      },
      log(),
    );
    expect(moved.unwrap()).toEqual({ placementServerId: it_.ids.worker2, restarted: true });
    const saved = (await loadManifest(it_)).unwrap().manifest;
    expect(saved?.databases.postgres?.server).toBe("worker-2");
    expect(await it_.pending(saved?.databases)).toEqual([]);
  });

  it("copied by a clone, gets a server before it ever starts", async () => {
    const it_ = await seedCluster();
    await it_.apply({ postgres: { engine: "postgres", server: "worker-1" } });
    const source = await it_.row("postgres");
    await db
      .update(resource)
      .set({ placementServerId: null })
      .where(eq(resource.projectId, it_.projectId));
    const cloned = await cloneResources(
      {
        projectId: it_.projectId,
        organizationId: it_.organizationId,
        resourceIds: [source?.id ?? expect.fail("no database")],
      },
      log(),
    );
    const copy = cloned.unwrap().created[0]?.name ?? expect.fail("nothing cloned");
    expect((await it_.row(copy))?.placementServerId).toBe(it_.ids.controlPlane);
  });
});
