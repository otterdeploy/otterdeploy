/**
 * The graph's live state, against the shapes the Docker daemon really returns:
 * a task names its service by ID only, and a filter naming an unknown service
 * fails the whole call.
 */
import type { Task } from "@otterdeploy/docker";

import { createId, ID_PREFIX, type ResourceId } from "@otterdeploy/shared/id";
import { Result } from "better-result";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ServiceTaskInfo } from "../service-tasks";

import { groupSwarmTasks, type SwarmReader } from "../service-tasks-swarm";

const service = (id: string, name: string) => ({ ID: id, Spec: { Name: name } });

/** As the daemon sends it: empty `Labels`, no name in `Spec`. */
const task = (serviceId: string, state: string): Task => ({
  ID: `task-${serviceId}`,
  Labels: {},
  Spec: { ContainerSpec: { Image: "postgres:18" }, ForceUpdate: 0 },
  ServiceID: serviceId,
  Slot: 1,
  DesiredState: "running",
  Status: { State: state },
});

function daemon(services: ReturnType<typeof service>[], tasks: Task[]) {
  const listTasks = vi.fn<SwarmReader["tasks"]["list"]>(async ({ filters }) => {
    const unknown = filters.service.find((ref) => !services.some((s) => s.ID === ref));
    if (unknown) return Result.err(new Error(`service ${unknown} not found`));
    return Result.ok(tasks.filter((t) => filters.service.includes(t.ServiceID ?? "")));
  });
  const docker: SwarmReader = {
    services: { list: async () => Result.ok(services) },
    tasks: { list: listTasks },
  };
  return { listTasks, docker };
}

const resourceId = () => createId(ID_PREFIX.resource);

describe("groupSwarmTasks", () => {
  it("files a task under its service by ID, the only reference a task has", async () => {
    const db = resourceId();
    const grouped = new Map<ResourceId, ServiceTaskInfo[]>([[db, []]]);
    const { docker } = daemon([service("s1", "od-shop-db")], [task("s1", "running")]);

    await groupSwarmTasks(
      docker,
      new Map([["od-shop-db", { resourceId: db, service: "db" }]]),
      grouped,
    );

    expect(grouped.get(db)).toMatchObject([{ state: "running", service: "db", label: "db.1" }]);
  });

  it("keeps the rest of the project live when one service does not exist", async () => {
    const [db, web] = [resourceId(), resourceId()];
    const grouped = new Map<ResourceId, ServiceTaskInfo[]>([
      [db, []],
      [web, []],
    ]);
    const { docker } = daemon([service("s1", "od-shop-db")], [task("s1", "running")]);

    await groupSwarmTasks(
      docker,
      new Map([
        ["od-shop-db", { resourceId: db, service: null }],
        ["od-shop-web", { resourceId: web, service: null }],
      ]),
      grouped,
    );

    expect(grouped.get(db)).toHaveLength(1);
    expect(grouped.get(web)).toEqual([]);
  });

  it("asks for nothing when none of the project's services exist", async () => {
    const web = resourceId();
    const { docker, listTasks } = daemon([service("s9", "someone-elses")], []);

    await groupSwarmTasks(
      docker,
      new Map([["od-shop-web", { resourceId: web, service: null }]]),
      new Map([[web, []]]),
    );

    expect(listTasks).not.toHaveBeenCalled();
  });
});
