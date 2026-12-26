/**
 * `database.performance.*` handlers: the Queries tab.
 *
 * Every read is: guard the resource, open the caller's workbench session on it
 * (the same tunnel the Data tab uses; there is no other path to a managed
 * database), run the probes, derive. The probes are catalog SELECTs, so the
 * connection is the read-only one. The three controls open the read-write
 * session instead and need the write scope.
 */
import { ORPCError } from "@orpc/server";
import { db } from "@otterdeploy/db";
import { databaseResource, project, resource } from "@otterdeploy/db/schema";
import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { Connection } from "../../data";
import type { DataContext } from "../data/plumbing";

import { requirePermission } from "../..";
import { enforceResourceScope } from "../../authz/project-scope-guards";
import { closeSession, liveSession, openSession, ownerOf, sessionKey } from "../../data";
import { toDataError } from "../../data/errors";
import { deriveOverview, deriveStatements } from "../../database-performance/derive";
import { findings, healthSummary } from "../../database-performance/findings";
import {
  probeActivity,
  probeDatabase,
  probeStatements,
  probeStatsReset,
  probeStatus,
  runControl,
} from "../../database-performance/probes";
import { probeIndexes, probeTables } from "../../database-performance/probes-catalog";
import { open, raise, viewerIdOf } from "../data/plumbing";
import { setPostgresExtensions } from "../project/postgres/extensions";
import { restartDatabaseResource } from "../project/postgres/restart";

type Errors = Parameters<typeof open>[3] & {
  NOT_ENABLED: (init: { data: { preloaded: boolean; extension: boolean } }) => Error;
};
type Context = DataContext & Parameters<typeof enforceResourceScope>[0];

/** Connect, and refuse anything that is not Postgres. Callers guard first. */
async function openPostgres(
  context: Context,
  resourceId: Parameters<typeof enforceResourceScope>[1],
  mode: "read-only" | "read-write",
  errors: Errors,
): Promise<Connection> {
  const connection = await open(context, { kind: "resource", resourceId }, mode, errors);
  if (connection.target.engine !== "postgres") {
    throw errors.UNSUPPORTED({ data: { engine: connection.target.engine } });
  }
  return connection;
}

/** Run probes inside the data runtime's error boundary. */
async function probe<T>(errors: Errors, run: () => Promise<T>): Promise<T> {
  const result = await Result.tryPromise({ try: run, catch: toDataError });
  if (result.isErr()) throw raise(result.error, errors);
  return result.value;
}

/**
 * Open, run, and self-heal a dead tunnel once.
 *
 * A restart (the enable flow's own restart included) replaces the container
 * under the session's relay, so the registry still answers with a tunnel to a
 * container that no longer exists and every probe reports UNREACHABLE until
 * the session is reopened. Closing the caller's session and retrying once
 * turns "broken until the idle reaper" into one extra round trip.
 */
function keyFor(context: Context, resourceId: Parameters<typeof enforceResourceScope>[1]) {
  return sessionKey({
    owner: ownerOf(viewerIdOf(context)),
    organizationId: context.activeOrganizationId,
    target: { kind: "resource", resourceId },
  });
}

/**
 * Make sure the caller has a live session on the database.
 *
 * Opening the Queries tab IS asking to look at the database, so the reads
 * establish the session themselves instead of depending on the client's
 * mount-time openSession having won the race (or on the registry surviving a
 * server restart). Idempotent: an existing live session is joined.
 */
async function ensureSession(
  context: Context,
  resourceId: Parameters<typeof enforceResourceScope>[1],
  errors: Errors,
): Promise<void> {
  if (liveSession(keyFor(context, resourceId))) return;
  const opened = await openSession({
    owner: ownerOf(viewerIdOf(context)),
    organizationId: context.activeOrganizationId,
    target: { kind: "resource", resourceId },
  });
  if (opened.isErr()) throw raise(opened.error, errors);
}

async function withPostgres<T>(
  context: Context,
  resourceId: Parameters<typeof enforceResourceScope>[1],
  mode: "read-only" | "read-write",
  errors: Errors,
  run: (connection: Connection) => Promise<T>,
): Promise<T> {
  // Before any session exists: a key scoped to another project must not even
  // open a tunnel to this database.
  await enforceResourceScope(context, resourceId);
  await ensureSession(context, resourceId, errors);
  const connection = await openPostgres(context, resourceId, mode, errors);
  const first = await Result.tryPromise({ try: () => run(connection), catch: (cause) => cause });
  if (first.isOk()) return first.value;
  // A contract error thrown inside `run` (NOT_ENABLED) is already the answer.
  if (first.error instanceof ORPCError) throw first.error;
  const mapped = toDataError(first.error);
  if (mapped.reason !== "unreachable" && mapped.reason !== "timeout") {
    throw raise(mapped, errors);
  }
  closeSession(keyFor(context, resourceId));
  await ensureSession(context, resourceId, errors);
  const reopened = await openPostgres(context, resourceId, mode, errors);
  const second = await Result.tryPromise({ try: () => run(reopened), catch: (cause) => cause });
  if (second.isOk()) return second.value;
  if (second.error instanceof ORPCError) throw second.error;
  throw raise(toDataError(second.error), errors);
}

async function requireEnabled(connection: Connection, errors: Errors) {
  const status = await probe(errors, () => probeStatus(connection));
  if (!status.enabled) {
    throw errors.NOT_ENABLED({
      data: { preloaded: status.preloaded, extension: status.extension },
    });
  }
  return status;
}

/** A statistics read: record its target, then probe on the read-only session. */
function readStats<T>(
  call: {
    input: { resourceId: Parameters<typeof enforceResourceScope>[1] };
    context: Context;
    errors: Errors;
  },
  run: (connection: Connection) => Promise<T>,
): Promise<T> {
  const { input, context, errors } = call;
  context.log.set({ target: { type: "resource", id: input.resourceId } });
  return withPostgres(context, input.resourceId, "read-only", errors, run);
}

const read = requirePermission({ database: ["read"] }).database.performance;
const write = requirePermission({ database: ["write"] }).database.performance;

export const performanceRouter = {
  status: read.status.handler(async ({ input, context, errors }) => {
    return readStats({ input, context, errors }, async (connection) => {
      const status = await probeStatus(connection);
      const statsResetMs = status.enabled ? await probeStatsReset(connection) : null;
      return { ...status, statsResetMs };
    });
  }),

  overview: read.overview.handler(async ({ input, context, errors }) => {
    return readStats({ input, context, errors }, async (connection) => {
      await requireEnabled(connection, errors);
      const [samples, database, activity, indexes, statsResetMs] = await Promise.all([
        probeStatements(connection, 200),
        probeDatabase(connection),
        probeActivity(connection),
        probeIndexes(connection, false),
        probeStatsReset(connection),
      ]);
      const statements = deriveStatements(samples, database);
      return deriveOverview({
        statements,
        db: database,
        sessions: activity.sessions,
        indexBlksHit: indexes.reduce((a, i) => a + i.blksHit, 0),
        indexBlksRead: indexes.reduce((a, i) => a + i.blksRead, 0),
        statsResetMs,
      });
    });
  }),

  statements: read.statements.handler(async ({ input, context, errors }) => {
    return readStats({ input, context, errors }, async (connection) => {
      await requireEnabled(connection, errors);
      const [samples, database, statsResetMs] = await Promise.all([
        probeStatements(connection, input.limit),
        probeDatabase(connection),
        probeStatsReset(connection),
      ]);
      return { statsResetMs, statements: deriveStatements(samples, database) };
    });
  }),

  activity: read.activity.handler(async ({ input, context, errors }) => {
    return readStats({ input, context, errors }, (connection) => probeActivity(connection));
  }),

  health: read.health.handler(async ({ input, context, errors }) => {
    return readStats({ input, context, errors }, async (connection) => {
      const status = await probeStatus(connection);
      const [samples, database, activity, tables, indexes, statsResetMs] = await Promise.all([
        status.enabled ? probeStatements(connection, 200) : Promise.resolve([]),
        probeDatabase(connection),
        probeActivity(connection),
        probeTables(connection, status.bloatExact),
        probeIndexes(connection, status.bloatExact),
        status.enabled ? probeStatsReset(connection) : Promise.resolve(null),
      ]);
      const statements = deriveStatements(samples, database);
      const health = {
        statements: samples,
        tables,
        indexes,
        db: database,
        activity,
        statsResetMs,
        bloatExact: status.bloatExact,
      };
      const list = findings(health, statements, activity.sampledAtMs);
      return {
        checkedAtMs: activity.sampledAtMs,
        summary: healthSummary(list, health),
        findings: list,
      };
    });
  }),

  enable: write.enable.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: { type: "resource", id: input.resourceId },
      performanceEnable: { restart: input.restart },
    });
    await enforceResourceScope(context, input.resourceId);
    const [row] = await db
      .select({ projectId: resource.projectId, extensions: databaseResource.extensions })
      .from(resource)
      .innerJoin(databaseResource, eq(databaseResource.resourceId, resource.id))
      .innerJoin(project, eq(project.id, resource.projectId))
      .where(
        and(
          eq(resource.id, input.resourceId),
          eq(project.organizationId, context.activeOrganizationId),
        ),
      )
      .limit(1);
    if (!row) throw errors.NOT_FOUND();

    const ref = {
      projectId: row.projectId,
      organizationId: context.activeOrganizationId,
      resourceId: input.resourceId,
    };
    // Persist through the one extension write path, so Settings agrees.
    const persisted = await setPostgresExtensions(
      { ...ref, extensions: [...(row.extensions ?? []), "pg_stat_statements", "pgstattuple"] },
      context.log,
    );
    if (persisted.isErr()) {
      throw errors.QUERY_FAILED({ data: { reason: persisted.error.message } });
    }
    // The control plane is not on the project network, so the write path's
    // best-effort CREATE EXTENSION may not have reached the server. The
    // session tunnel does; run it here, idempotently.
    await withPostgres(context, input.resourceId, "read-write", errors, async (connection) => {
      await runControl(connection, "CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
      await runControl(connection, "CREATE EXTENSION IF NOT EXISTS pgstattuple");
    });
    if (!input.restart) return { restarted: false };
    const restarted = await restartDatabaseResource(ref, context.log);
    if (restarted.isErr()) {
      throw errors.QUERY_FAILED({ data: { reason: restarted.error.message } });
    }
    return { restarted: true };
  }),

  resetStatements: write.resetStatements.handler(async ({ input, context, errors }) => {
    context.log.set({ target: { type: "resource", id: input.resourceId }, performanceReset: true });
    return withPostgres(context, input.resourceId, "read-write", errors, async (connection) => {
      await runControl(connection, "SELECT pg_stat_statements_reset()");
      return { ok: true };
    });
  }),

  cancelBackend: write.cancelBackend.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: { type: "resource", id: input.resourceId },
      performanceCancel: { pid: input.pid, terminate: input.terminate },
    });
    const fn = input.terminate ? "pg_terminate_backend" : "pg_cancel_backend";
    return withPostgres(context, input.resourceId, "read-write", errors, async (connection) => {
      await runControl(connection, `SELECT ${fn}($1::int)`, [input.pid]);
      return { ok: true };
    });
  }),
};
