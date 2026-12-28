/**
 * Engine adapter registry. The swarm spec / create flow / connection-string
 * builder all read engine-specific knobs (image, env scheme, healthcheck,
 * mount path, ready-line pattern) from these adapters instead of branching
 * on the engine name in line.
 *
 * Adding a new engine = one new adapter file + one line of registration.
 */

import { type DatabaseEngine } from "@otterdeploy/shared/database-engines";

export interface ConnectionStringInput {
  username: string;
  password: string;
  host: string;
  /** Omit to render the URL without a port so the client falls back to
   *  the scheme's default (5432 for postgres, 6379 for redis, etc.).
   *  Use this for public/Caddy-fronted URLs that live on the engine's
   *  standard port: `host:5432` reads as noise to operators. Internal
   *  URLs always pass a port. */
  port?: number;
  databaseName: string;
  /** Postgres-style SSL controls. Ignored by engines that don't speak it. */
  sslmode?: "require" | "prefer" | "disable";
  sslnegotiation?: "direct";
  /** Mongo's authentication database. Omitted → `admin`, where the container's
   *  root user lives. A database hosted on a shared mongo server passes its own
   *  name here: `db.createUser` puts the tenant's credential in the tenant's
   *  database, so authenticating against `admin` would fail. */
  authSource?: string;
}

export interface DatabaseEngineAdapter {
  readonly engine: DatabaseEngine;
  /** Short engine slug used in container + volume names (e.g. "pg" for
   *  postgres, "mongo" for mongodb). Stays compact so the full names
   *  like `otterdeploy-pg-<project>-<resource>` don't blow past docker's
   *  64-char limit on long project + resource names. */
  readonly nameShort: string;
  /** Default `<repo>:<tag>` for fresh deployments. Honours the catalog's
   *  defaultTag: change the tag in `shared/database-engines.ts` to repin. */
  readonly defaultImage: string;
  /** Port the container listens on inside the swarm overlay network. */
  readonly port: number;
  /** Volume mount target inside the container. Used as-is for engines whose
   *  layout is stable across versions. Engines whose data-dir layout can
   *  change by major version (postgres 18's pg_ctlcluster-style dirs) should
   *  also implement `resolveMount`: callers must prefer that when present. */
  readonly mountTarget: string;
  /** Version-aware mount resolution. When present, callers MUST use this
   *  instead of the static `mountTarget`: it inspects the resolved
   *  `<repo>:<tag>` image and returns the mount target (and any extra env
   *  needed to match, e.g. PGDATA) for that specific version. Falls back to
   *  `mountTarget` for engines that don't define it. */
  resolveMount?(image: string): { target: string; env?: string[] };
  /** Env keys this engine reserves for identity, anything user-set with one
   *  of these names gets filtered out of `extraEnv` so the operator can't
   *  accidentally break the boot by overriding e.g. POSTGRES_PASSWORD. */
  readonly reservedEnvKeys: ReadonlySet<string>;
  /** Build the docker Env array entries for the engine's identity vars
   *  (user / pass / db). Returned as `KEY=value` strings, ready to splice
   *  into ContainerSpec.Env after the user's extraEnv. */
  buildEnv(input: { username: string; password: string; databaseName: string }): string[];
  /** What the image's entrypoint is given to run, in place of the image's CMD
   *  (swarm `Args`, docker `Cmd`): never a replacement for the entrypoint,
   *  which sets the engine up first. Used by engines that pass
   *  auth via command-line flags rather than env (e.g. redis-server
   *  --requirepass), or server settings that only exist at start
   *  (postgres `-c shared_preload_libraries`). `image` is the resolved
   *  `<repo>:<tag>` the container will run, for engines whose flags depend
   *  on the bundled image. Undefined means "use the image's CMD". */
  buildCommand?(input: { password: string; image: string }): string[] | undefined;
  /** Docker healthcheck command: exec'd as a single shell string via
   *  CMD-SHELL. Must exit 0 when the engine is ready to serve queries. */
  buildHealthcheck(input: { username: string; password: string; databaseName: string }): string;
  /** Build a client connection string for display + DATABASE_URL. */
  buildConnectionString(input: ConnectionStringInput): string;
  /** Regex matched against container stdout/stderr during the boot-log
   *  tail. When this matches, the create stream exits the boot tail and
   *  reports success. */
  readonly readyPattern: RegExp;
}

import { clickhouseAdapter } from "./clickhouse";
import { mariadbAdapter } from "./mariadb";
import { mongodbAdapter } from "./mongodb";
import { postgresAdapter } from "./postgres";
import { redisAdapter } from "./redis";

const ADAPTERS: Record<DatabaseEngine, DatabaseEngineAdapter> = {
  postgres: postgresAdapter,
  redis: redisAdapter,
  mariadb: mariadbAdapter,
  mongodb: mongodbAdapter,
  clickhouse: clickhouseAdapter,
};

export function getEngineAdapter(engine: DatabaseEngine): DatabaseEngineAdapter {
  return ADAPTERS[engine];
}

/** Resolve the volume mount (target + any extra env) for a given adapter +
 *  resolved image. Every call-site that mounts a database's data volume
 *  (swarm spec builder, plain-docker driver, stack renderer) should go
 *  through this instead of reading `adapter.mountTarget` directly, so a
 *  version-aware engine (postgres 18+) can't drift between them. */
export function resolveDatabaseMount(
  adapter: DatabaseEngineAdapter,
  image: string,
): { target: string; env: string[] } {
  const resolved = adapter.resolveMount?.(image);
  return { target: resolved?.target ?? adapter.mountTarget, env: resolved?.env ?? [] };
}

/** Resolve the catalog default image for an engine. Useful for create flows
 *  that haven't yet plumbed an explicit version through the request. */
export function defaultImageFor(engine: DatabaseEngine): string {
  return ADAPTERS[engine].defaultImage;
}
