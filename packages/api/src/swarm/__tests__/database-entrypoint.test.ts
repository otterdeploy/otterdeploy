/**
 * A database image's entrypoint has to run: it initializes the data directory,
 * creates the user from the env and drops from root to the engine's own user.
 *
 * Swarm calls that slot `Command`, and calls the command it is given `Args`.
 * With the engine's command written to `Command`, a new Postgres never started:
 * `"root" execution of the PostgreSQL server is not permitted`.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import type { ProvisionSwarmDatabaseInput } from "../database";

import { type FakeDockerDaemon, startFakeDockerDaemon } from "../../__tests__/fake-docker-daemon";
import { databaseToSpec } from "../../otterd/translate";
import { updateSwarmDatabase } from "../database";
import { getEngineAdapter } from "../database-engines";
import { buildDatabaseSpec } from "../database-internals";

const socketPath = vi.hoisted(() => {
  const path = `/tmp/otterdeploy-db-entrypoint-${process.pid}.sock`;
  /* oxlint-disable-next-line node/no-process-env -- test env boundary: the swarm driver reads DOCKER_HOST through Docker.fromEnv */
  process.env.DOCKER_HOST = `unix://${path}`;
  return path;
});
vi.mock("../client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../client")>()),
  ensureProjectNetwork: async () => "otterdeploy-acme",
}));

const input = (
  engine: ProvisionSwarmDatabaseInput["engine"],
  image?: string,
): ProvisionSwarmDatabaseInput => ({
  engine,
  image,
  resourceId: "res_1",
  serviceName: "acme-db",
  volumeName: "acme-db-data",
  hostnameAlias: "acme-db.internal",
  databaseName: "app",
  username: "app",
  password: "s3cret",
  projectSlug: "acme",
  deploymentId: "dep_1",
});

const swarmContainer = (of: ProvisionSwarmDatabaseInput) =>
  buildDatabaseSpec(of, "otterdeploy-acme").TaskTemplate.ContainerSpec;

const ENGINES = ["postgres", "redis", "mariadb", "mongodb", "clickhouse"] as const;

describe("the image's entrypoint is never replaced", () => {
  test.each(ENGINES)("%s", (engine) => {
    const expected = getEngineAdapter(engine).buildCommand?.({
      password: "s3cret",
      image: getEngineAdapter(engine).defaultImage,
    });
    const swarm = swarmContainer(input(engine));
    expect(swarm).not.toHaveProperty("Command");
    expect(Reflect.get(swarm, "Args")).toEqual(expected);

    // otterd names the two slots the same way.
    const otterd = databaseToSpec(input(engine), { nodeId: null }).unwrap().task.container;
    expect(otterd.command).toBeUndefined();
    expect(otterd.args).toEqual(expected);
  });

  test("redis still gets its password, postgres its preload library", () => {
    expect(Reflect.get(swarmContainer(input("redis")), "Args")).toEqual(
      expect.arrayContaining(["redis-server", "--requirepass", "s3cret"]),
    );
    expect(Reflect.get(swarmContainer(input("postgres")), "Args")).toContain(
      "shared_preload_libraries=pg_stat_statements",
    );
  });
});

describe("the next roll of a service that has the wrong Command", () => {
  let dockerd: FakeDockerDaemon;
  beforeAll(() => {
    dockerd = startFakeDockerDaemon(socketPath);
  });
  afterAll(() => dockerd.stop());

  const server = ["postgres", "-c", "shared_preload_libraries=pg_stat_statements"];
  test.each([
    ["as it was created", { Command: server }],
    ["repaired by hand", { Command: ["docker-entrypoint.sh"], Args: server }],
  ])("%s", async (_, containerSpec) => {
    const service = {
      id: "db1",
      name: "acme-db",
      version: 4,
      updateState: null,
      updateMessage: null,
      afterUpdate: [],
      afterRollback: [],
      tasks: [{ state: "running", createdAt: "2026-10-07T10:00:00Z" }],
      updates: [],
      live: { replicas: 1, forceUpdate: 1 },
      previous: null,
      containerSpec,
    };
    dockerd.state.services = [service];
    await updateSwarmDatabase(input("postgres"));
    expect(service.updates).toHaveLength(1);
    expect(service.containerSpec).not.toHaveProperty("Command");
    expect(service.containerSpec).toMatchObject({
      Args: expect.arrayContaining(["postgres"]),
      Mounts: [{ Source: "acme-db-data" }],
    });
  });
});
