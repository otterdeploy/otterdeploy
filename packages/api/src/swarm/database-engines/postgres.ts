import { DATABASE_ENGINES, databaseDataMount } from "@otterdeploy/shared/database-engines";

import type { DatabaseEngineAdapter } from "./index";

const meta = DATABASE_ENGINES.postgres;

/**
 * Libraries every managed Postgres preloads at server start.
 *
 * `pg_stat_statements` is contrib, but it is also a PRELOAD library: without
 * it in `shared_preload_libraries` the extension can be created and its view
 * still errors ("must be loaded via shared_preload_libraries"). That is
 * exactly what the Settings toggle used to ship. Preloading costs a few
 * percent of CPU at most and every managed Postgres product does it, so it is
 * unconditional here and the toggle only ever means `CREATE EXTENSION`.
 *
 * Image-bundled extensions that preload themselves through their entrypoint's
 * config (TimescaleDB) are kept in the list, because a `-c` on the command
 * line overrides the file and would silently drop them.
 */
export function postgresPreloadLibraries(image: string): string[] {
  const bundled = /timescaledb/i.test(image) ? ["timescaledb"] : [];
  return [...bundled, "pg_stat_statements"];
}

/**
 * The server command for a managed Postgres container. The official image's
 * entrypoint runs `postgres …` after initdb, so flags here reach the server
 * on every boot, including the first. `track_io_timing` is what makes
 * pg_stat_statements' I/O columns non-zero; it is cheap on every platform
 * that has a fast clock, which is every one we run on.
 */
export function postgresServerCommand(image: string): string[] {
  return [
    "postgres",
    "-c",
    `shared_preload_libraries=${postgresPreloadLibraries(image).join(",")}`,
    "-c",
    "track_io_timing=on",
  ];
}

export const postgresAdapter: DatabaseEngineAdapter = {
  engine: "postgres",
  nameShort: "pg",
  defaultImage: `${meta.dockerImage}:${meta.defaultTag}`,
  port: meta.defaultPort,
  mountTarget: meta.dataDir,
  // Version-aware (postgres 18+ mounts the parent dir): the rule lives with
  // the catalog so the create wizard previews the same path this mounts.
  resolveMount: (image) => ({ target: databaseDataMount("postgres", image) }),
  reservedEnvKeys: new Set(["POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD"]),
  buildEnv: ({ username, password, databaseName }) => [
    `POSTGRES_DB=${databaseName}`,
    `POSTGRES_USER=${username}`,
    `POSTGRES_PASSWORD=${password}`,
  ],
  buildCommand: ({ image }) => postgresServerCommand(image),
  buildHealthcheck: ({ username, databaseName }) => `pg_isready -U ${username} -d ${databaseName}`,
  buildConnectionString: ({
    username,
    password,
    host,
    port,
    databaseName,
    sslmode,
    sslnegotiation,
  }) => {
    const params: string[] = [];
    if (sslmode) params.push(`sslmode=${sslmode}`);
    if (sslnegotiation) params.push(`sslnegotiation=${sslnegotiation}`);
    const query = params.length > 0 ? `?${params.join("&")}` : "";
    const hostPort = port == null ? host : `${host}:${port}`;
    return `${meta.scheme}://${username}:${password}@${hostPort}/${databaseName}${query}`;
  },
  readyPattern: /ready to accept connections/i,
};
