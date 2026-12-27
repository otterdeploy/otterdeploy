/**
 * Where a database nobody placed goes. Its data stays on the machine it first
 * starts on, so this must be the same answer every time, never whichever node
 * the scheduler liked.
 */
import type { Node } from "@otterdeploy/docker";

import { idSchema } from "@otterdeploy/shared/id";
import { describe, expect, it } from "vite-plus/test";

import { defaultDatabaseServer, resolveNewDatabaseServer } from "../database-home";

const server = (id: string, name: string, host: string, hostname: string, buildServer = false) => ({
  id: idSchema.server.parse(id),
  name,
  host,
  hostname,
  buildServer,
});
const controlPlane = server("srv_cp", "localhost", "127.0.0.1", "cp");
const worker1 = server("srv_w1", "worker-1", "10.0.0.7", "w1");
const worker2 = server("srv_w2", "worker-2", "10.0.0.8", "w2");
const builder = server("srv_b", "builder", "10.0.0.9", "b", true);

const node = (
  hostname: string,
  availability: "active" | "drain" = "active",
  state = "ready",
): Node => ({
  ID: `node${hostname}`,
  Description: { Hostname: hostname },
  Status: { State: state },
  Spec: { Availability: availability },
});

describe("defaultDatabaseServer", () => {
  it("is the control plane, wherever it sits in the lists", () => {
    const result = defaultDatabaseServer({
      servers: [worker1, worker2, controlPlane],
      nodes: [node("w1"), node("w2"), node("cp")],
    });
    expect(result.unwrap()).toBe("srv_cp");
  });

  it("pins on a single server too, so adding one later can't move the database", () => {
    const result = defaultDatabaseServer({ servers: [controlPlane], nodes: [node("cp")] });
    expect(result.unwrap()).toBe("srv_cp");
  });

  it("is the one server left when the control plane takes no workloads", () => {
    const result = defaultDatabaseServer({
      servers: [controlPlane, worker1, builder],
      nodes: [node("cp", "drain"), node("w1"), node("b")],
    });
    expect(result.unwrap()).toBe("srv_w1");
  });

  it("refuses to pick between several servers, and names them", () => {
    const result = defaultDatabaseServer({
      servers: [controlPlane, worker1, worker2, builder],
      nodes: [node("cp", "drain"), node("w1"), node("w2"), node("b")],
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toContain('"worker-1", "worker-2"');
      expect(result.error.message).not.toContain("builder");
    }
  });

  it("does not count a server that is down", () => {
    const result = defaultDatabaseServer({
      servers: [controlPlane, worker1, worker2],
      nodes: [node("cp", "drain"), node("w1"), node("w2", "active", "down")],
    });
    expect(result.unwrap()).toBe("srv_w1");
  });

  it("leaves it unpinned only when the one node has no server row", () => {
    const only = { servers: [controlPlane], nodes: [node("renamed")] };
    expect(defaultDatabaseServer(only).unwrap()).toBeNull();
    const two = { servers: [controlPlane], nodes: [node("renamed"), node("other")] };
    expect(defaultDatabaseServer(two).isErr()).toBe(true);
  });
});

describe("resolveNewDatabaseServer", () => {
  const hosted = (serverId: string | null) =>
    resolveNewDatabaseServer({
      name: "blog",
      serverId,
      hosted: true,
      organizationId: idSchema.organization.parse("org_1"),
    });

  it("gives a database inside a shared server no placement, and refuses one", async () => {
    expect((await hosted(null)).unwrap()).toBeNull();
    const refused = await hosted("srv_w1");
    expect(refused.isErr() && refused.error.message).toContain("no placement of its own");
  });
});
