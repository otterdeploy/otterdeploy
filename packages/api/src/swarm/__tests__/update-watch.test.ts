/**
 * The swarm side of the health-gated cutover: a rolling update is
 * over when swarm says so (`UpdateStatus`), not when some task, usually the OLD
 * one mid start-first, reads `running`. Driven against a fake daemon on a unix
 * socket; every Docker call is the shipped code.
 */
import { Docker } from "@otterdeploy/docker";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import type { SwarmServiceSpec } from "../service";

import {
  type FakeService,
  type FakeDockerDaemon,
  startFakeDockerDaemon,
} from "../../__tests__/fake-docker-daemon";
import { DEFAULT_READY_TIMEOUT_MS } from "../../runtime/readiness";
import { waitForServiceReady } from "../internals";
import { settleSwarmUpdate } from "../update-settle";
import {
  awaitSwarmPort,
  awaitSwarmUpdate,
  rollBackSwarmService,
  swarmUpdateOutcome,
  type WatchedUpdate,
} from "../update-watch";

const socketPath = vi.hoisted(() => {
  const path = `/tmp/otterdeploy-swarm-watch-${process.pid}.sock`;
  /* oxlint-disable-next-line node/no-process-env -- test env boundary: the swarm driver reads DOCKER_HOST through Docker.fromEnv */
  process.env.DOCKER_HOST = `unix://${path}`;
  return path;
});

let dockerd: FakeDockerDaemon;
let docker: Docker;

function addService(overrides: Partial<FakeService> = {}): FakeService {
  const svc: FakeService = {
    id: "svc1",
    name: "acme-web",
    version: 10,
    updateState: null,
    updateMessage: null,
    afterUpdate: [],
    afterRollback: ["rollback_started", "rollback_completed"],
    tasks: [{ state: "running", createdAt: "2026-10-07T10:00:00Z" }],
    updates: [],
    live: { replicas: 1, forceUpdate: 2 },
    previous: null,
    ...overrides,
  };
  dockerd.state.services.push(svc);
  return svc;
}

function addEdge(open: boolean) {
  dockerd.addContainer({
    name: "caddy",
    exec: () => (open ? { exitCode: 0 } : { exitCode: 1 }),
  });
}

const spec = (healthcheck: boolean): SwarmServiceSpec => ({
  resourceId: "res_1",
  resourceName: "web",
  projectSlug: "acme",
  serviceName: "acme-web",
  internalHostname: "acme-web.internal",
  image: "registry.example/acme-web:v2",
  env: {},
  replicas: 1,
  restart: { condition: "on-failure", delayMs: 1000 },
  healthcheck: healthcheck
    ? { cmd: ["true"], intervalMs: 1000, timeoutMs: 1000, retries: 1, startPeriodMs: 0 }
    : null,
  ports: [{ containerPort: 3000, protocol: "tcp", appProtocol: "http", isPrimary: true }],
  mounts: [],
  forceUpdateCounter: 2,
});

const target = { serviceId: "svc1", networkName: "otterdeploy-acme", wasServing: true };
const watched = (): WatchedUpdate => ({ docker, serviceId: "svc1", spec: spec(false) });

beforeAll(() => {
  dockerd = startFakeDockerDaemon(socketPath);
  docker = Docker.fromEnv();
});

afterAll(() => {
  docker.destroy();
  dockerd.stop();
});

beforeEach(() => {
  dockerd.state.containers = [];
  dockerd.state.services = [];
});

describe("the first swarm task", () => {
  function clock(tick: (elapsed: number) => void = () => {}) {
    let elapsed = 0;
    return {
      now: () => elapsed,
      sleep: async (ms: number) => {
        elapsed += ms;
        tick(elapsed);
      },
    };
  }

  test("a declared start period permits a slow first boot", async () => {
    const task = { state: "starting", createdAt: "2026-10-07T10:00:00Z" };
    addService({ tasks: [task] });
    const slow = spec(true);
    if (!slow.healthcheck) throw new Error("expected a healthcheck");
    slow.healthcheck.startPeriodMs = 300_000;
    const timer = clock((elapsed) => {
      if (elapsed >= 130_000) task.state = "running";
    });
    const result = await waitForServiceReady(docker, slow, target.networkName, timer);
    expect(result.status).toBe("running");
    expect(timer.now()).toBe(130_000);
  });

  test("a task without a healthcheck still has a deadline", async () => {
    addService({ tasks: [{ state: "starting", createdAt: "2026-10-07T10:00:00Z" }] });
    const timer = clock();
    const result = await waitForServiceReady(docker, spec(false), target.networkName, timer);
    expect(result.status).toBe("error");
    expect(result.errorMessage).toContain("did not become ready");
    expect(timer.now()).toBe(DEFAULT_READY_TIMEOUT_MS);
  });

  test("a rejected task returns its failure immediately", async () => {
    addService({
      tasks: [{ state: "rejected", createdAt: "2026-10-07T10:00:00Z", err: "denied" }],
    });
    const timer = clock();
    const result = await waitForServiceReady(docker, spec(true), target.networkName, timer);
    expect(result.errorMessage).toBe("denied");
    expect(timer.now()).toBe(0);
  });
});

describe("swarmUpdateOutcome", () => {
  test("maps every UpdateStatus swarm reports", () => {
    expect(swarmUpdateOutcome(undefined)).toEqual({ kind: "updating" });
    expect(swarmUpdateOutcome({ State: "updating" })).toEqual({ kind: "updating" });
    expect(swarmUpdateOutcome({ State: "rollback_started" })).toEqual({ kind: "updating" });
    expect(swarmUpdateOutcome({ State: "completed" })).toEqual({ kind: "completed" });
    expect(swarmUpdateOutcome({ State: "rollback_completed", Message: " task failed " })).toEqual({
      kind: "rolled-back",
      message: "task failed",
    });
    expect(swarmUpdateOutcome({ State: "paused", Message: "" })).toEqual({
      kind: "paused",
      message: null,
    });
    expect(swarmUpdateOutcome({ State: "rollback_paused" }).kind).toBe("paused");
  });
});

describe("awaitSwarmUpdate", () => {
  test("waits through `updating` until swarm reports the end", async () => {
    addService({ afterUpdate: ["updating", "updating", "completed"] });
    expect(await awaitSwarmUpdate(watched(), 30_000)).toEqual({ kind: "completed" });
  });

  test("gives up at its deadline, still updating", async () => {
    addService({ afterUpdate: ["updating"] });
    expect(await awaitSwarmUpdate(watched(), 50)).toEqual({ kind: "updating" });
  });
});

describe("rollBackSwarmService", () => {
  test("asks for rollback=previous and waits until swarm has rolled back", async () => {
    const svc = addService();
    expect(await rollBackSwarmService(watched())).toBe("restored");
    expect(svc.updates).toEqual([{ rollback: "previous" }]);
  });

  test("fails when the service is gone", async () => {
    expect(await rollBackSwarmService({ ...watched(), serviceId: "missing" })).toBe("failed");
  });
});

describe("awaitSwarmPort", () => {
  const plan = { timeoutMs: 1500, holdMs: 0, port: 3000, healthcheck: false };

  test("ready once the edge reaches the service", async () => {
    addService();
    addEdge(true);
    expect(await awaitSwarmPort(watched(), plan)).toBeNull();
  });

  test("nothing on the port for the window: the reason names it", async () => {
    addService();
    addEdge(false);
    expect(await awaitSwarmPort(watched(), plan)).toEqual({
      failed: "never became ready: nothing accepted a connection on port 3000 within 2s",
    });
  });

  test("no port declared: nothing to wait for", async () => {
    expect(await awaitSwarmPort(watched(), { ...plan, port: null })).toBeNull();
  });
});

describe("settleSwarmUpdate", () => {
  test("a rollout swarm rolled back is a failure that names the task's error", async () => {
    addService({
      updateState: "rollback_completed",
      updateMessage: "update rolled back due to failure or early termination of task",
      tasks: [
        { state: "running", createdAt: "2026-10-07T10:00:00Z" },
        { state: "failed", err: "task: non-zero exit (1)", createdAt: "2026-10-07T10:01:00Z" },
      ],
    });
    const status = await settleSwarmUpdate(docker, spec(true), target);
    expect(status).toMatchObject({ status: "error", rolledBack: true });
    expect(status.errorMessage).toBe(
      "new version failed and swarm rolled it back: task: non-zero exit (1); the previous version keeps serving",
    );
  });

  test("a paused rollout is a failure without a rollback claim", async () => {
    addService({ updateState: "paused", updateMessage: "update paused due to failure" });
    const status = await settleSwarmUpdate(docker, spec(true), target);
    expect(status).toMatchObject({ status: "error", rolledBack: false });
    expect(status.errorMessage).toBe(
      "new version failed and the rollout is paused: update paused due to failure",
    );
  });

  test("completed with a healthcheck: swarm already gated it, the service runs", async () => {
    addService({ updateState: "completed" });
    const status = await settleSwarmUpdate(docker, spec(true), target);
    expect(status.status).toBe("running");
  });
});
