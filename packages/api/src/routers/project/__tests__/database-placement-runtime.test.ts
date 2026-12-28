/**
 * A database pinned to a worker on the plain-Docker runtime kept running on
 * the control plane: the pin was recorded and the restart that "applied" it
 * started the engine where it already was. The pin is now refused, and
 * nothing is written.
 *
 * On Swarm, pinning a running database to the machine it is already on was
 * refused as a move that loses its data, and applying it restarted the engine.
 * It is neither: the pin is applied in place.
 */

import { idSchema } from "@otterdeploy/shared/id";
import { Result } from "better-result";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const servers = vi.hoisted(() => [
  { id: "srv_cp", name: "localhost", host: "127.0.0.1" },
  { id: "srv_w1", name: "w1", host: "10.0.0.7" },
]);
const live = vi.hoisted(() => ({ status: "draft", placementServerId: "" }));
/** The swarm node the database's task runs on. */
const swarm = vi.hoisted(() => ({ taskNode: "" }));
const updateService = vi.hoisted(() => vi.fn());
const setResourcePlacement = vi.hoisted(() => vi.fn(async () => undefined));
const restartDatabaseResource = vi.hoisted(() => vi.fn());

vi.mock("../../../runtime", () => ({ isSwarmRuntime: vi.fn() }));
vi.mock("../../server/queries", () => ({
  getServerInOrg: async (input: { serverId: string }) =>
    servers.find((s) => s.id === input.serverId),
  getServerByNameInOrg: async () => undefined,
}));
vi.mock("../queries", () => ({ getProjectInOrg: async () => ({ id: "prj_1" }) }));
vi.mock("../queries/postgres-resource", () => ({
  getDatabaseResourceRecord: async () => ({
    resource: {
      id: "res_db",
      name: "db",
      status: live.status,
      placementServerId: live.placementServerId || null,
    },
    database: { engine: "postgres", hostResourceId: null, serviceName: "db-service" },
  }),
}));
vi.mock("../manifest-env-sync", () => ({ syncManifestDatabaseServer: async () => undefined }));
vi.mock("../../../swarm/resolve-placement", () => ({
  // srv_w1 → nodew1
  resolvePlacementForProject: async (input: { placementServerId: string }) => ({
    nodeId: input.placementServerId.replace("srv_", "node"),
  }),
}));
vi.mock("@otterdeploy/docker", () => ({
  Docker: {
    fromEnv: () => ({
      destroy: () => undefined,
      tasks: {
        list: async () => Result.ok([{ NodeID: swarm.taskNode, Status: { State: "running" } }]),
      },
      services: {
        getService: () => ({
          inspect: async () =>
            Result.ok({
              Version: { Index: 7 },
              Spec: { Name: "db-service", TaskTemplate: { ForceUpdate: 3 } },
            }),
          update: async (spec: unknown) => {
            updateService(spec);
            return Result.ok({});
          },
        }),
      },
    }),
  },
}));
vi.mock("../../service/queries", () => ({ setResourcePlacement }));
vi.mock("../postgres", () => ({ restartDatabaseResource }));

import { silentLog as log } from "../../../__tests__/silent-log";
import { PlacementNeedsSwarmError } from "../../../lib/placement-seed";
import { isSwarmRuntime } from "../../../runtime";
import { DatabaseMoveDataLossError, setDatabasePlacement } from "../database-placement";

const input = (serverId: string) => ({
  projectId: idSchema.project.parse("prj_1"),
  resourceId: idSchema.resource.parse("res_db"),
  organizationId: idSchema.organization.parse("org_1"),
  serverId,
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(live, { status: "draft", placementServerId: "" });
});

describe("database placement", () => {
  it("refuses a worker on plain Docker and records nothing", async () => {
    vi.mocked(isSwarmRuntime).mockReturnValue(false);
    const result = await setDatabasePlacement(input("srv_w1"), log);
    expect(result.isErr() && PlacementNeedsSwarmError.is(result.error)).toBe(true);
    expect(setResourcePlacement).not.toHaveBeenCalled();
  });

  it("pins to the control plane on plain Docker", async () => {
    vi.mocked(isSwarmRuntime).mockReturnValue(false);
    const result = await setDatabasePlacement(input("srv_cp"), log);
    expect(result.isOk()).toBe(true);
    expect(setResourcePlacement).toHaveBeenCalledWith("res_db", "srv_cp");
  });

  it("pins to a worker on Swarm", async () => {
    vi.mocked(isSwarmRuntime).mockReturnValue(true);
    const result = await setDatabasePlacement(input("srv_w1"), log);
    expect(result.isOk()).toBe(true);
    expect(setResourcePlacement).toHaveBeenCalledWith("res_db", "srv_w1");
  });

  it("pins a running database to the machine it is on, without a restart", async () => {
    vi.mocked(isSwarmRuntime).mockReturnValue(true);
    live.status = "valid";
    swarm.taskNode = "nodew1";
    const result = await setDatabasePlacement(input("srv_w1"), log);
    expect(result.unwrap()).toEqual({ placementServerId: "srv_w1", restarted: false });
    expect(setResourcePlacement).toHaveBeenCalledWith("res_db", "srv_w1");
    expect(restartDatabaseResource).not.toHaveBeenCalled();
    // The live spec, with the constraint added and ForceUpdate NOT bumped:
    // bumping it is what makes swarm replace the task.
    expect(updateService).toHaveBeenCalledWith({
      version: 7,
      Name: "db-service",
      TaskTemplate: { ForceUpdate: 3, Placement: { Constraints: ["node.id == nodew1"] } },
    });
  });

  it("refuses any other machine, and changes nothing", async () => {
    vi.mocked(isSwarmRuntime).mockReturnValue(true);
    live.status = "valid";
    swarm.taskNode = "nodew2";
    const result = await setDatabasePlacement(input("srv_w1"), log);
    expect(result.isErr() && DatabaseMoveDataLossError.is(result.error)).toBe(true);
    expect(setResourcePlacement).not.toHaveBeenCalled();
    expect(updateService).not.toHaveBeenCalled();
    expect(restartDatabaseResource).not.toHaveBeenCalled();
  });
});
