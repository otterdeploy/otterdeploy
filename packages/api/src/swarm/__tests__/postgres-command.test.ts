import { describe, expect, test } from "vite-plus/test";

import { postgresAdapter } from "../database-engines/postgres";
import { postgresPreloadLibraries, postgresServerCommand } from "../database-engines/postgres";

describe("postgres server command", () => {
  test("preloads pg_stat_statements and turns on I/O timing on the stock image", () => {
    expect(postgresServerCommand("postgres:18-alpine")).toEqual([
      "postgres",
      "-c",
      "shared_preload_libraries=pg_stat_statements",
      "-c",
      "track_io_timing=on",
    ]);
  });

  test("keeps timescaledb's own preload ahead of ours so a -c does not drop it", () => {
    expect(postgresPreloadLibraries("timescale/timescaledb:latest-pg17")).toEqual([
      "timescaledb",
      "pg_stat_statements",
    ]);
    expect(postgresServerCommand("timescale/timescaledb:latest-pg17")[2]).toBe(
      "shared_preload_libraries=timescaledb,pg_stat_statements",
    );
  });

  test("pgvector and postgis images need no extra preload", () => {
    expect(postgresPreloadLibraries("pgvector/pgvector:pg17")).toEqual(["pg_stat_statements"]);
    expect(postgresPreloadLibraries("postgis/postgis:17-3.4")).toEqual(["pg_stat_statements"]);
  });

  test("the adapter exposes it through buildCommand", () => {
    expect(postgresAdapter.buildCommand?.({ password: "x", image: "postgres:17" })).toEqual(
      postgresServerCommand("postgres:17"),
    );
  });
});
