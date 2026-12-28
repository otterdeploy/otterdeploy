/**
 * A private image on an added server: the login has to travel in the
 * `X-Registry-Auth` header of the service request. In the body the engine
 * ignores it and the node pulls anonymously.
 */
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";

import type { SwarmServiceSpec } from "../service";

import {
  type FakeDockerDaemon,
  type FakeService,
  startFakeDockerDaemon,
} from "../../__tests__/fake-docker-daemon";
import { updateSwarmService } from "../service";
import { registryAuthHeader } from "../service-docker";

const socketPath = vi.hoisted(() => {
  const path = `/tmp/otterdeploy-swarm-login-${process.pid}.sock`;
  /* oxlint-disable-next-line node/no-process-env -- test env boundary: the swarm driver reads DOCKER_HOST */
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
  dockerd.state.services = [];
});

function addService(): FakeService {
  const svc: FakeService = {
    id: "svc1",
    name: "acme-web",
    version: 10,
    updateState: null,
    updateMessage: null,
    afterUpdate: [],
    afterRollback: [],
    tasks: [],
    updates: [],
    live: { replicas: 1, forceUpdate: 1 },
    previous: null,
  };
  dockerd.state.services.push(svc);
  return svc;
}

const spec = (registryAuth: SwarmServiceSpec["registryAuth"]): SwarmServiceSpec => ({
  resourceId: "res_1",
  resourceName: "web",
  projectSlug: "acme",
  serviceName: "acme-web",
  internalHostname: "acme-web.internal",
  image: "registry.example/acme-web:v2",
  env: {},
  // Zero replicas: nothing to wait for, the request itself is what is tested.
  replicas: 0,
  restart: { condition: "on-failure", delayMs: 1000 },
  healthcheck: null,
  ports: [{ containerPort: 3000, protocol: "tcp", appProtocol: "http", isPrimary: true }],
  mounts: [],
  forceUpdateCounter: 2,
  registryAuth,
});

test("the registry login goes out in the header", async () => {
  const svc = addService();
  const login = { username: "ci", password: "s3cret", serveraddress: "registry.example" };
  await updateSwarmService(spec(login));
  expect(JSON.parse(Buffer.from(svc.registryAuth ?? "", "base64url").toString())).toEqual(login);
});

test("a public image sends none", async () => {
  const svc = addService();
  await updateSwarmService(spec(null));
  expect(svc.registryAuth).toBeNull();
});

test("the header uses the URL-safe alphabet and keeps its padding", () => {
  // `??>` and `~~~` are where plain base64 has "/" and "+".
  const header = registryAuthHeader({ password: "??>??>~~~~" });
  expect(header).toMatch(/^[A-Za-z0-9_-]+=*$/);
  expect(header.length % 4).toBe(0);
});
