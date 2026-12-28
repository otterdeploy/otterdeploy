/**
 * Against a migrated Postgres: the last pause or resume wins.
 *
 * On a real install a paused service came back by itself, and a resumed one was
 * stopped again minutes later: by the older rollout, which was still waiting,
 * and by the browser, which sent the timed-out pause a second time.
 *
 * The runtime is a stand-in that keeps the desired replicas and waits the way
 * a driver does: until its signal lets it go.
 */
import type { OrganizationId, ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { createRequestLogger } from "evlog";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { RolloutControl } from "../../../swarm/rollout-control";

interface World {
  /** Replicas of every write, in order. */
  writes: number[];
  /** What a start waits for; a stop is over at once. */
  readiness: Promise<void>;
  /** Runs once, between the record being read and the write. */
  beforeWrite: (() => Promise<unknown>) | null;
  started: () => void;
}

const world = vi.hoisted((): World => ({
  writes: [],
  readiness: Promise.resolve(),
  beforeWrite: null,
  started: () => {},
}));

vi.mock("../../../runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../runtime")>();
  const { OutdatedSpecError } = await import("../../../swarm/rollout-control");
  const update = async (
    spec: { serviceName: string; replicas: number },
    _log: unknown,
    control: RolloutControl = {},
  ) => {
    const before = world.beforeWrite;
    world.beforeWrite = null;
    await before?.();
    if (await control.outdated?.()) throw new OutdatedSpecError(spec.serviceName);
    world.writes.push(spec.replicas);
    world.started();
    const released = new Promise<void>((resolve) => {
      if (control.signal?.aborted) resolve();
      control.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    if (spec.replicas > 0) await Promise.race([world.readiness, released]);
    return {
      serviceId: "s",
      serviceName: spec.serviceName,
      networkName: "n",
      status: spec.replicas > 0 ? "running" : "stopped",
      health: null,
    };
  };
  return { ...actual, runtime: () => ({ ...actual.runtime(), update }) };
});

const { seedOrganization, seedProject, seedService, uniq } =
  await import("../../../__tests__/postgres-seed");
const { pauseService, resumeService } = await import("../pause");
const { redeployOne } = await import("../redeploy");
const { getServiceRecord, markServicePaused } = await import("../queries");

const log = () => createRequestLogger({ method: "TEST", path: "/pause" });

interface Seeded {
  projectId: ProjectId;
  organizationId: OrganizationId;
  resourceId: ResourceId;
  slug: string;
}

async function seed(): Promise<Seeded> {
  const organizationId = await seedOrganization("pause");
  const project = await seedProject(organizationId);
  const { resourceId } = await seedService({
    projectId: project.projectId,
    environmentId: project.mainEnvironmentId,
    name: `web-${uniq()}`,
  });
  return { projectId: project.projectId, organizationId, resourceId, slug: project.slug };
}

async function saved(ref: Seeded) {
  const record = await getServiceRecord(ref.projectId, ref.resourceId);
  return { replicas: record?.service.replicas, paused: record?.service.pausedReplicas };
}

const neverReady = new Promise<void>(() => {});
const nextWrite = () => new Promise<void>((resolve) => (world.started = resolve));

beforeEach(() => {
  world.writes = [];
  world.readiness = Promise.resolve();
  world.beforeWrite = null;
  world.started = () => {};
});

describe("a request that arrives twice", () => {
  it("a late duplicate pause does not undo the resume after it", async () => {
    const ref = await seed();
    const pause = { ...ref, actionId: "click-1" };
    (await pauseService(pause, log())).unwrap();
    (await resumeService({ ...ref, actionId: "click-2" }, log())).unwrap();
    const answer = (await pauseService(pause, log())).unwrap();
    expect(answer.replicas).toBe(1);
    expect(await saved(ref)).toEqual({ replicas: 1, paused: null });
    expect(world.writes).toEqual([0, 1]);
  });

  it("a duplicate resume does not undo a later pause, and a new pause still works", async () => {
    const ref = await seed();
    (await pauseService({ ...ref, actionId: "p1" }, log())).unwrap();
    (await resumeService({ ...ref, actionId: "r1" }, log())).unwrap();
    (await pauseService({ ...ref, actionId: "p2" }, log())).unwrap();
    (await resumeService({ ...ref, actionId: "r1" }, log())).unwrap();
    expect(await saved(ref)).toEqual({ replicas: 0, paused: 1 });
    expect(world.writes).toEqual([0, 1, 0]);
  });
});

describe("a newer action takes over", () => {
  it("a pause does not wait for a rollout that never gets ready", async () => {
    const ref = await seed();
    world.readiness = neverReady;
    const writing = nextWrite();
    const rollout = redeployOne(ref.projectId, ref.resourceId, ref.slug, log());
    await writing;
    (await pauseService(ref, log())).unwrap();
    (await rollout).unwrap();
    expect(world.writes).toEqual([1, 0]);
    expect(await saved(ref)).toEqual({ replicas: 0, paused: 1 });
  });

  it("a pause during a resume wins, and the service ends paused", async () => {
    const ref = await seed();
    (await pauseService(ref, log())).unwrap();
    world.readiness = neverReady;
    const writing = nextWrite();
    const resuming = resumeService(ref, log());
    await writing;
    (await pauseService(ref, log())).unwrap();
    (await resuming).unwrap();
    expect(world.writes).toEqual([0, 1, 0]);
    expect(await saved(ref)).toEqual({ replicas: 0, paused: 1 });
  });
});

describe("a rollout in another process", () => {
  it("rolls the paused state when the pause came in before its write", async () => {
    const ref = await seed();
    world.beforeWrite = () => markServicePaused(ref.resourceId);
    (await redeployOne(ref.projectId, ref.resourceId, ref.slug, log())).unwrap();
    expect(world.writes).toEqual([0]);
  });

  it("puts the paused state back when the pause came in while it waited", async () => {
    const ref = await seed();
    const waited = nextWrite().then(() => markServicePaused(ref.resourceId));
    world.readiness = waited.then(() => {});
    (await redeployOne(ref.projectId, ref.resourceId, ref.slug, log())).unwrap();
    expect(world.writes).toEqual([1, 0]);
  });
});

it("two pauses at once remember the replica count once", async () => {
  const ref = await seed();
  await Promise.all([pauseService(ref, log()), pauseService(ref, log())]);
  expect(await saved(ref)).toEqual({ replicas: 0, paused: 1 });
  (await resumeService(ref, log())).unwrap();
  expect(await saved(ref)).toEqual({ replicas: 1, paused: null });
});
