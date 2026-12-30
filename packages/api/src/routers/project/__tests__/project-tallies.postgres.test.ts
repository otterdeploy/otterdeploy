import { Result } from "better-result";
import { expect, it, vi } from "vite-plus/test";

import {
  seedDatabase,
  seedOrganization,
  seedProject,
  seedService,
  uniq,
} from "../../../__tests__/postgres-seed";
import { createComposeRecord } from "../../compose/queries";
import { listProjects } from "../projects";

const manager = vi.hoisted(() => ({
  services: { list: vi.fn() },
  containers: { list: vi.fn(async () => Result.ok([])) },
  destroy: vi.fn(),
}));
vi.mock("../../../lib/docker-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/docker-client")>()),
  createRequestDockerClient: () => manager,
}));

it("counts Compose members and standalone services once across the swarm", async () => {
  vi.stubEnv("DEPLOY_RUNTIME", "swarm");
  try {
    const organizationId = await seedOrganization("cards");
    const { projectId, mainEnvironmentId: environmentId } = await seedProject(organizationId);
    const scope = { projectId, environmentId };
    const stack = await createComposeRecord({
      ...scope,
      name: "site",
      stackName: `site-${uniq()}`,
      source: "inline",
      composeContent: "services:\n  web:\n    image: nginx:alpine\n",
      services: [],
    });
    const web = await seedService({
      ...scope,
      name: "web",
      stackId: stack.resource.id,
      composeService: "web",
    });
    const worker = await seedService({ ...scope, name: "worker" });
    const paused = await seedService({ ...scope, name: "paused" });
    const database = await seedDatabase({ ...scope, name: "db", tag: "cards" });
    const empty = await seedProject(organizationId);
    const other = await seedProject(await seedOrganization("other"));
    const foreign = await seedService({
      projectId: other.projectId,
      environmentId: other.mainEnvironmentId,
      name: "web",
    });
    const service = (id: string, running: number) => ({
      Spec: { Labels: { "otterdeploy.resource.id": id } },
      ServiceStatus: { RunningTasks: running, DesiredTasks: running },
    });
    manager.services.list.mockResolvedValue(
      Result.ok([
        service(web.resourceId, 3),
        service(worker.resourceId, 1),
        service(paused.resourceId, 0),
        service(stack.resource.id, 1),
        service(database.resourceId, 1),
        service(foreign.resourceId, 1),
      ]),
    );

    const cards = await listProjects({ organizationId });
    expect(cards).toHaveLength(2);
    expect(cards).toContainEqual(
      expect.objectContaining({
        id: projectId,
        runningServiceCount: 2,
        serviceCount: 3,
        databaseCount: 1,
        routeCount: 0,
      }),
    );
    expect(cards).toContainEqual(
      expect.objectContaining({
        id: empty.projectId,
        runningServiceCount: 0,
        serviceCount: 0,
        databaseCount: 0,
        routeCount: 0,
      }),
    );
    expect(manager.services.list).toHaveBeenCalledTimes(1);
    expect(manager.containers.list).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
