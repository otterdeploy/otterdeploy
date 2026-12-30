import { idSchema } from "@otterdeploy/shared/id";
import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { countRunningServicesByProject } from "../running-services";

const client = vi.hoisted(() => ({
  services: { list: vi.fn() },
  containers: { list: vi.fn() },
  destroy: vi.fn(),
}));
const refs = vi.hoisted(() => vi.fn());
const swarm = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/docker-client", () => ({ createRequestDockerClient: () => client }));
vi.mock("../../../runtime", () => ({ isSwarmRuntime: swarm }));
vi.mock("../queries", () => ({ listServiceResourceRefsByOrg: refs }));

const org = (name: string) => idSchema.organization.parse(`org_${name}`);
const labels = (id: string) => ({ "otterdeploy.resource.id": id });
const filters = { label: ["otterdeploy.managed=true"] };

beforeEach(() => {
  vi.resetAllMocks();
  swarm.mockReturnValue(true);
  refs.mockResolvedValue([
    { id: "res_web", projectId: "prj_a" },
    { id: "res_worker", projectId: "prj_a" },
    { id: "res_jobs", projectId: "prj_b" },
  ]);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("running services on project cards", () => {
  it("uses cluster status, skips paused and missing services, and deduplicates legacy IDs", async () => {
    const service = (id: string, running: number, desired: number) => ({
      Spec: { Labels: labels(id) },
      ServiceStatus: { RunningTasks: running, DesiredTasks: desired },
    });
    client.services.list.mockResolvedValue(
      Result.ok([
        service("resource_web", 3, 5),
        service("res_web", 1, 1),
        service("res_worker", 1, 0),
        service("res_jobs", 0, 1),
        { Spec: { Labels: labels("res_other") } },
        { Spec: {} },
      ]),
    );
    const counts = await countRunningServicesByProject(org("swarm"));
    expect(counts).toEqual(new Map([["prj_a", 1]]));
    expect(client.services.list).toHaveBeenCalledWith({ status: true, filters });
    expect(client.containers.list).not.toHaveBeenCalled();
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("counts standalone Docker containers once per configured service", async () => {
    swarm.mockReturnValue(false);
    client.containers.list.mockResolvedValue(
      Result.ok([
        { Labels: labels("resource_web") },
        { Labels: labels("res_web") },
        { Labels: labels("res_jobs") },
        { Labels: labels("res_other") },
        { Labels: {} },
      ]),
    );
    expect(await countRunningServicesByProject(org("local"))).toEqual(
      new Map([
        ["prj_a", 1],
        ["prj_b", 1],
      ]),
    );
    expect(client.containers.list).toHaveBeenCalledWith({ all: false, filters });
    expect(client.services.list).not.toHaveBeenCalled();
  });

  it("distinguishes missing manager status or a failed read from a real zero and retries immediately", async () => {
    client.services.list
      .mockResolvedValueOnce(Result.ok([{ Spec: { Labels: labels("res_web") } }]))
      .mockResolvedValueOnce(Result.err(new Error("not a manager")))
      .mockResolvedValueOnce(Result.ok([]));
    const id = org("retry");
    expect(await countRunningServicesByProject(id)).toBeNull();
    expect(await countRunningServicesByProject(id)).toBeNull();
    expect(await countRunningServicesByProject(id)).toEqual(new Map());
    expect(client.destroy).toHaveBeenCalledTimes(3);
  });

  it("releases the client if the manager never replies", async () => {
    vi.useFakeTimers();
    client.services.list.mockReturnValue(new Promise(() => {}));
    const pending = countRunningServicesByProject(org("timeout"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeNull();
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("keeps a fresh count if an older request times out after the cache expires", async () => {
    vi.useFakeTimers();
    client.services.list
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(Result.ok([]));
    const id = org("overlap");
    const pending = countRunningServicesByProject(id);
    expect(countRunningServicesByProject(id)).toBe(pending);
    await vi.advanceTimersByTimeAsync(3_100);
    const fresh = countRunningServicesByProject(id);
    expect(await fresh).toEqual(new Map());
    await vi.advanceTimersByTimeAsync(1_900);
    expect(await pending).toBeNull();
    expect(countRunningServicesByProject(id)).toBe(fresh);
    expect(client.services.list).toHaveBeenCalledTimes(2);
  });

  it("skips the daemon for an organization without services", async () => {
    refs.mockResolvedValue([]);
    expect(await countRunningServicesByProject(org("empty"))).toEqual(new Map());
    expect(client.services.list).not.toHaveBeenCalled();
    expect(client.containers.list).not.toHaveBeenCalled();
  });
});
