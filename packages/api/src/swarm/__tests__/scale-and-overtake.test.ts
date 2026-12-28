/**
 * Scaling to zero and back, and a rollout someone else overtook.
 *
 * Measured on a real swarm: neither a scale to zero nor a start from zero ever
 * gets an `UpdateStatus`. The watch read that as "still updating" until its
 * deadline and then rolled the service back, so a pause came undone after two
 * minutes, and a replica someone had started since was set to zero again.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import type { SwarmServiceSpec } from "../service";

import {
  type FakeDockerDaemon,
  type FakeService,
  startFakeDockerDaemon,
} from "../../__tests__/fake-docker-daemon";
import { OutdatedSpecError } from "../rollout-control";
import { updateSwarmService } from "../service";

const socketPath = vi.hoisted(() => {
  const path = `/tmp/otterdeploy-swarm-scale-${process.pid}.sock`;
  /* oxlint-disable-next-line node/no-process-env -- test env boundary: the swarm driver reads DOCKER_HOST through Docker.fromEnv */
  process.env.DOCKER_HOST = `unix://${path}`;
  return path;
});
vi.mock("../client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../client")>()),
  ensureProjectNetwork: async () => "otterdeploy-acme",
}));

let dockerd: FakeDockerDaemon;
beforeAll(() => {
  dockerd = startFakeDockerDaemon(socketPath);
});
afterAll(() => dockerd.stop());
beforeEach(() => {
  dockerd.state.containers = [];
  dockerd.state.services = [];
});

const at = (second: number) => `2026-10-07T10:00:${String(second).padStart(2, "0")}Z`;

function addService(overrides: Partial<FakeService> = {}): FakeService {
  const svc: FakeService = {
    id: "svc1",
    name: "acme-web",
    version: 10,
    updateState: null,
    updateMessage: null,
    afterUpdate: [],
    afterRollback: ["rollback_completed"],
    tasks: [{ state: "running", createdAt: at(0), forceUpdate: 1 }],
    updates: [],
    live: { replicas: 1, forceUpdate: 1 },
    previous: null,
    ...overrides,
  };
  dockerd.state.services.push(svc);
  return svc;
}

const addEdge = (open: () => boolean) =>
  dockerd.addContainer({ name: "caddy", exec: () => ({ exitCode: open() ? 0 : 1 }) });

const spec = (over: Partial<SwarmServiceSpec> = {}): SwarmServiceSpec => ({
  resourceId: "res_1",
  resourceName: "web",
  projectSlug: "acme",
  serviceName: "acme-web",
  internalHostname: "acme-web.internal",
  image: "registry.example/acme-web:v2",
  env: {},
  replicas: 1,
  restart: { condition: "on-failure", delayMs: 1000 },
  healthcheck: { cmd: ["true"], intervalMs: 1000, timeoutMs: 1000, retries: 1, startPeriodMs: 0 },
  ports: [{ containerPort: 3000, protocol: "tcp", appProtocol: "http", isPrimary: true }],
  mounts: [],
  forceUpdateCounter: 2,
  ...over,
});

describe("zero replicas", () => {
  test("is done when the containers are gone, and is not rolled back", async () => {
    const svc = addService({ onUpdate: (s) => void (s.tasks = []) });
    addEdge(() => false);
    const rolled = await updateSwarmService(spec({ replicas: 0, healthcheck: null }));
    expect(rolled.status).toBe("stopped");
    expect(svc.updates).toEqual([{ rollback: null }]);
    expect(svc.live.replicas).toBe(0);
  });

  test("waits for a container that is still stopping", async () => {
    const svc = addService();
    setTimeout(() => (svc.tasks = [{ state: "shutdown", createdAt: at(0) }]), 300);
    const rolled = await updateSwarmService(spec({ replicas: 0 }));
    expect(rolled.status).toBe("stopped");
    expect(svc.tasks[0]?.state).toBe("shutdown");
  });
});

describe("a start from zero", () => {
  test("is done when its task runs, without an update status", async () => {
    const svc = addService({ live: { replicas: 0, forceUpdate: 1 }, tasks: [] });
    svc.onUpdate = (s) => (s.tasks = [{ state: "running", createdAt: at(1), forceUpdate: 2 }]);
    expect((await updateSwarmService(spec())).status).toBe("running");
  });

  test("that keeps failing says why, and is not put back to zero", async () => {
    const svc = addService({ live: { replicas: 0, forceUpdate: 1 }, tasks: [] });
    svc.onUpdate = (s) =>
      (s.tasks = [1, 2, 3].map((n) => ({
        state: "failed",
        err: "task: non-zero exit (3)",
        createdAt: at(n),
        forceUpdate: 2,
      })));
    const rolled = await updateSwarmService(spec());
    expect(rolled).toMatchObject({ status: "error", rolledBack: false });
    expect(rolled.errorMessage).toContain("non-zero exit (3)");
    expect(svc.live.replicas).toBe(1);
  });

  test("a wait that ran out leaves it starting", async () => {
    const svc = addService({ live: { replicas: 0, forceUpdate: 1 }, tasks: [] });
    svc.onUpdate = (s) => (s.tasks = [{ state: "starting", createdAt: at(1), forceUpdate: 2 }]);
    const rolled = await updateSwarmService(spec(), undefined, {
      signal: AbortSignal.timeout(50),
    });
    expect(rolled.status).toBe("starting");
    expect(svc.updates).toHaveLength(1);
  });
});

describe("a rollout that was overtaken", () => {
  test("does not roll back what someone else set since", async () => {
    const svc = addService({ afterUpdate: ["completed"] });
    // Its port never opens. While it waits, another process pauses the service.
    addEdge(() => {
      svc.live = { replicas: 0, forceUpdate: 3 };
      svc.version += 1;
      return false;
    });
    const rolled = await updateSwarmService(spec({ healthcheck: null }));
    expect(rolled.status).toBe("stopped");
    expect(svc.updates).toEqual([{ rollback: null }]);
    expect(svc.live).toEqual({ replicas: 0, forceUpdate: 3 });
  });

  test("while it was starting is taken back, so the good version stays the one to return to", async () => {
    const good = { replicas: 1, forceUpdate: 1 };
    const svc = addService({
      updateState: "updating",
      live: { replicas: 1, forceUpdate: 2 },
      previous: good,
    });
    svc.onUpdate = (s) => {
      if (s.live.forceUpdate !== 3) return;
      s.tasks = [{ state: "running", createdAt: at(3), forceUpdate: 3 }];
      s.afterUpdate = ["completed"];
    };
    const rolled = await updateSwarmService(spec({ forceUpdateCounter: 3 }));
    expect(rolled.status).toBe("running");
    expect(svc.updates).toEqual([{ rollback: "previous" }, { rollback: null }]);
    expect(svc.previous).toEqual(good);
  });

  test("before its write does not write", async () => {
    const svc = addService();
    const rolling = updateSwarmService(spec(), undefined, { outdated: async () => true });
    await expect(rolling).rejects.toBeInstanceOf(OutdatedSpecError);
    expect(svc.updates).toEqual([]);
  });

  test("between its check and its write is refused by swarm, and asks again", async () => {
    let paused = false;
    const svc = addService({
      beforeUpdate: () => {
        paused = true;
        svc.live = { replicas: 0, forceUpdate: 3 };
        svc.version += 1;
      },
    });
    const rolling = updateSwarmService(spec(), undefined, { outdated: async () => paused });
    await expect(rolling).rejects.toBeInstanceOf(OutdatedSpecError);
    expect(svc.live).toEqual({ replicas: 0, forceUpdate: 3 });
  });
});
