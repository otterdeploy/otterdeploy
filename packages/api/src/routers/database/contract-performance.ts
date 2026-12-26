/**
 * `database.performance.*`: the Queries tab's contract. Live reads of a
 * managed Postgres's own statistics (pg_stat_statements, pg_stat_activity,
 * pg_stat_user_tables / indexes, pg_settings) through the caller's workbench
 * session, plus the three controls that change server state.
 *
 * Reads need `database: read`; the controls need `database: write`, the same
 * scope the workbench's writes use. Shapes live in
 * `database-performance/schema.ts` so the rules and the wire cannot drift.
 */
import { oc } from "@orpc/contract";
import { ID_PREFIX, zId } from "@otterdeploy/shared/id";
import * as z from "zod";

import {
  findingSchema,
  healthSummarySchema,
  overviewSchema,
  sessionSchema,
  statementSchema,
  statusSchema,
} from "../../database-performance/schema";
import { dataErrors } from "../data/contract";

const tag = "database";
const basePath = "/database";
const resourceIdField = zId(ID_PREFIX.resource);
const input = z.object({ resourceId: resourceIdField });

/** Same failure set as `data.*`: the session and its tunnel are the path. */
const performanceErrors = {
  ...dataErrors,
  UNSUPPORTED: {
    status: 422 as const,
    message: "Query statistics are only available for Postgres" as const,
    data: z.object({ engine: z.string() }),
  },
  NOT_ENABLED: {
    status: 409 as const,
    message: "pg_stat_statements is not enabled on this database" as const,
    data: z.object({ preloaded: z.boolean(), extension: z.boolean() }),
  },
};

export const performanceContract = {
  status: oc
    .errors(performanceErrors)
    .meta({ path: `${basePath}/{resourceId}/performance/status`, tag, method: "GET" })
    .input(input)
    .output(statusSchema),

  overview: oc
    .errors(performanceErrors)
    .meta({ path: `${basePath}/{resourceId}/performance/overview`, tag, method: "GET" })
    .input(input)
    .output(overviewSchema),

  statements: oc
    .errors(performanceErrors)
    .meta({ path: `${basePath}/{resourceId}/performance/statements`, tag, method: "GET" })
    .input(input.extend({ limit: z.number().int().positive().max(500).default(200) }))
    .output(
      z.object({
        statsResetMs: z.number().nullable(),
        statements: z.array(statementSchema),
      }),
    ),

  activity: oc
    .errors(performanceErrors)
    .meta({ path: `${basePath}/{resourceId}/performance/activity`, tag, method: "GET" })
    .input(input)
    .output(z.object({ sampledAtMs: z.number(), sessions: z.array(sessionSchema) })),

  health: oc
    .errors(performanceErrors)
    .meta({ path: `${basePath}/{resourceId}/performance/health`, tag, method: "GET" })
    .input(input)
    .output(
      z.object({
        checkedAtMs: z.number(),
        summary: healthSummarySchema,
        findings: z.array(findingSchema),
      }),
    ),

  // ── Controls (database: write) ──────────────────────────────────────────
  /** Persist + create the statistics extensions, and restart when the
   *  running server was started before they were preloaded. */
  enable: oc
    .errors(performanceErrors)
    .meta({ path: `${basePath}/{resourceId}/performance/enable`, tag, method: "POST" })
    .input(input.extend({ restart: z.boolean().default(false) }))
    .output(z.object({ restarted: z.boolean() })),

  resetStatements: oc
    .errors(performanceErrors)
    .meta({ path: `${basePath}/{resourceId}/performance/reset`, tag, method: "POST" })
    .input(input)
    .output(z.object({ ok: z.boolean() })),

  /** pg_cancel_backend, or pg_terminate_backend when `terminate` is set. */
  cancelBackend: oc
    .errors(performanceErrors)
    .meta({ path: `${basePath}/{resourceId}/performance/cancel`, tag, method: "POST" })
    .input(
      input.extend({ pid: z.number().int().positive(), terminate: z.boolean().default(false) }),
    )
    .output(z.object({ ok: z.boolean() })),
};
