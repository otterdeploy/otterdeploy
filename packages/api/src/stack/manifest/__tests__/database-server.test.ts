/**
 * `server` on a manifest database: which machine it runs on, and so where its
 * data is. It must survive the round trip, show up in the diff, and never be
 * combined with `host`, whose database lives wherever its server does.
 */
import { describe, expect, it } from "vite-plus/test";

import { type CurrentState, diffManifest, manifestSchema, resolveEnvironment } from "..";

const manifest = (databases: unknown, environments?: unknown) =>
  manifestSchema.safeParse({ project: "acme", databases, environments });

const live = (server: string | null): CurrentState => ({
  services: {},
  composes: {},
  databases: {
    db: {
      name: "db",
      engine: "postgres",
      publicEnabled: false,
      previewBranching: false,
      extraEnv: {},
      host: null,
      server,
    },
  },
});

const diff = (databases: unknown, current: CurrentState) =>
  diffManifest(manifest(databases).data ?? expect.fail("manifest did not parse"), current);

describe("database server in the manifest", () => {
  it("is kept for every engine", () => {
    for (const engine of ["postgres", "redis", "mariadb", "mongodb"]) {
      const parsed = manifest({ db: { engine, server: "worker-1" } });
      expect(parsed.data?.databases.db).toEqual({ engine, server: "worker-1" });
    }
  });

  it("is refused beside `host`, in the base and in an environment", () => {
    const both = { engine: "postgres", host: "pg", server: "worker-1" };
    for (const parsed of [
      manifest({ db: both }),
      manifest({}, { staging: { databases: { db: both } } }),
    ]) {
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toContain("no placement of its own");
      expect(parsed.error?.issues[0]?.path.slice(-3)).toEqual(["databases", "db", "server"]);
    }
  });

  it("is refused when an environment adds it to a hosted database", () => {
    const parsed = manifest(
      { db: { engine: "postgres", host: "pg" } },
      { staging: { databases: { db: { server: "worker-1" } } } },
    );
    const resolved = parsed.data && resolveEnvironment(parsed.data, "staging");
    expect(resolved?.isErr()).toBe(true);
  });
});

describe("database server in the diff", () => {
  it("is shown on a create", () => {
    const [change] = diff(
      { db: { engine: "postgres", server: "worker-1" } },
      { services: {}, databases: {}, composes: {} },
    );
    expect(change).toMatchObject({ kind: "create", details: { server: "worker-1" } });
  });

  it("is a no-op on the machine the database is on, and when it is omitted", () => {
    const noop = [{ kind: "no-op", resource: "database", name: "db" }];
    expect(diff({ db: { engine: "postgres", server: "worker-1" } }, live("worker-1"))).toEqual(
      noop,
    );
    expect(diff({ db: { engine: "postgres" } }, live("worker-1"))).toEqual(noop);
  });

  it("shows a machine that is not the one the database is on", () => {
    for (const from of ["worker-2", null]) {
      const [change] = diff({ db: { engine: "postgres", server: "worker-1" } }, live(from));
      expect(change).toMatchObject({
        kind: "update",
        details: { fields: { server: { from, to: "worker-1" } } },
      });
    }
  });
});
