/**
 * The wizard has to say where a database will live before it is created,
 * including when nobody picks: "default" must mean the machine the create
 * will actually use (packages/api/src/lib/database-home.ts).
 */
import { describe, expect, it } from "vite-plus/test";

import { SERVICE_KINDS } from "@/features/projects/data/service-kinds";

import { databaseServerOptions } from "../database-servers";
import { resourceDefaults } from "../schemas";
import { buildReviewModel } from "../steps/review-model";

const server = (
  name: string,
  over: Partial<Parameters<typeof databaseServerOptions>[0][number]> = {},
) => ({
  name,
  host: name === "localhost" ? "127.0.0.1" : "10.0.0.7",
  buildServer: false,
  availability: "active",
  provisionStatus: "ready",
  ...over,
});

const names = (servers: ReturnType<typeof server>[]) =>
  databaseServerOptions(servers).map((option) => option.label);

describe("databaseServerOptions", () => {
  it("offers every server that can run a database and marks the default", () => {
    expect(
      names([
        server("localhost"),
        server("worker-1"),
        server("builder", { buildServer: true }),
        server("drained", { availability: "drain" }),
        server("joining", { provisionStatus: "joining" }),
      ]),
    ).toEqual(["localhost (default)", "worker-1"]);
  });

  it("offers nothing when there is only one place to go", () => {
    expect(names([server("localhost")])).toEqual([]);
    expect(names([server("localhost"), server("b", { buildServer: true })])).toEqual([]);
  });
});

describe("the Server row on Review", () => {
  const kind = SERVICE_KINDS.find((k) => k.id === "postgres") ?? expect.fail("no postgres kind");
  const row = (
    values: Partial<typeof resourceDefaults>,
    servers = [server("localhost"), server("worker-1")],
  ) =>
    buildReviewModel(
      kind,
      { ...resourceDefaults, kindId: "postgres", name: "db", version: "18", ...values },
      null,
      undefined,
      databaseServerOptions(servers),
    ).server;

  it("names the default, then the pick", () => {
    expect(row({})).toBe("localhost (default)");
    expect(row({ databaseServerName: "worker-1" })).toBe("worker-1");
  });

  it("says so when there is no default and nothing was picked", () => {
    const servers = [
      server("localhost", { availability: "drain" }),
      server("worker-1"),
      server("worker-2"),
    ];
    expect(row({}, servers)).toContain("Not chosen");
  });

  it("is absent for a database inside a shared server, and with one server", () => {
    expect(row({ hostName: "pg" })).toBeUndefined();
    expect(row({}, [server("localhost")])).toBeUndefined();
  });
});
