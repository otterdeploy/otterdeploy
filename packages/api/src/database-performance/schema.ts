/**
 * Shapes the Queries tab speaks: what a probe of a managed Postgres becomes on
 * the wire. One place, shared by the contract (`routers/database/
 * contract-performance.ts`) and the pure modules that compute them, so the
 * rules cannot drift from what the client renders.
 *
 * Every timestamp is epoch milliseconds (the database's own clock), never a
 * `Date`: the client formats through `@/shared/lib/clock`.
 */
import * as z from "zod";

const statementFlagSchema = z.object({
  code: z.enum(["temp", "cold", "erratic", "seq_scan", "wal"]),
  level: z.enum(["warning", "info"]),
  detail: z.string(),
});

/** One normalized statement from pg_stat_statements, plus what is derived. */
export const statementSchema = z.object({
  queryId: z.string(),
  query: z.string(),
  kind: z.enum(["read", "write", "other"]),
  /** Tables named in the text, best effort (FROM / JOIN / UPDATE / INTO). */
  tables: z.array(z.string()),
  calls: z.number(),
  rows: z.number(),
  totalMs: z.number(),
  meanMs: z.number(),
  minMs: z.number(),
  maxMs: z.number(),
  stddevMs: z.number(),
  planMs: z.number(),
  sharedHit: z.number(),
  sharedRead: z.number(),
  sharedDirtied: z.number(),
  sharedWritten: z.number(),
  tempRead: z.number(),
  tempWritten: z.number(),
  /** Block read + write time (needs track_io_timing). */
  ioMs: z.number(),
  walBytes: z.number(),
  /** Share of all statement execution time since the last reset, 0–100. */
  pctTime: z.number(),
  pctCalls: z.number(),
  hitRatio: z.number(),
  rowsPerCall: z.number(),
  flags: z.array(statementFlagSchema),
  /** When min/max were last reset for this statement (PG17+), epoch ms. */
  minmaxSinceMs: z.number().nullable(),
});
export type Statement = z.infer<typeof statementSchema>;

export const sessionSchema = z.object({
  pid: z.number(),
  applicationName: z.string(),
  user: z.string(),
  clientAddr: z.string().nullable(),
  state: z.string(),
  waitEventType: z.string().nullable(),
  waitEvent: z.string().nullable(),
  /** Seconds the current statement has been running; null when idle. */
  querySecs: z.number().nullable(),
  /** Seconds the current transaction has been open; null outside one. */
  xactSecs: z.number().nullable(),
  blockedBy: z.array(z.number()),
  query: z.string(),
});
export type Session = z.infer<typeof sessionSchema>;

const findingLevelSchema = z.enum(["critical", "warning", "info", "healthy"]);

const findingGroupSchema = z.enum([
  "indexes",
  "vacuum",
  "queries",
  "activity",
  "settings",
  "cache",
  "connections",
]);

/** A rule's verdict: severity, the object, why, the numbers, and the fix. */
export const findingSchema = z.object({
  id: z.string(),
  level: findingLevelSchema,
  group: findingGroupSchema,
  title: z.string(),
  object: z.string(),
  why: z.string(),
  evidence: z.array(z.object({ label: z.string(), value: z.string() })),
  /** Remediation SQL, when one exists. Shown, never run automatically. */
  sql: z.string().nullable(),
  metric: z.object({ value: z.string(), label: z.string() }),
  /** The statement this finding is about, when it is about one. */
  queryId: z.string().nullable(),
});
export type Finding = z.infer<typeof findingSchema>;

export const statusSchema = z.object({
  /** `pg_stat_statements` is in shared_preload_libraries on the running server. */
  preloaded: z.boolean(),
  /** `CREATE EXTENSION pg_stat_statements` has run in this database. */
  extension: z.boolean(),
  /** `pgstattuple` is available for exact bloat numbers. */
  bloatExact: z.boolean(),
  trackIoTiming: z.boolean(),
  serverVersion: z.string(),
  /** Statement statistics are usable: preloaded AND the extension exists. */
  enabled: z.boolean(),
  /** When pg_stat_statements was last reset, epoch ms; null when unknown. */
  statsResetMs: z.number().nullable(),
});

const sessionSummarySchema = z.object({
  active: z.number(),
  idle: z.number(),
  idleInTransaction: z.number(),
  blocked: z.number(),
  /** Longest open transaction in seconds, null when none. */
  oldestTransactionSecs: z.number().nullable(),
});

export const overviewSchema = z.object({
  statsResetMs: z.number().nullable(),
  totals: z.object({ timeMs: z.number(), calls: z.number(), statements: z.number() }),
  /** Time-weighted mean per call across every statement. */
  meanMs: z.number(),
  /** Shared-buffer hit ratio from pg_stat_database, 0–100. */
  cacheHit: z.number(),
  indexHit: z.number(),
  diskReads: z.number(),
  /** tup_fetched / tup_returned, 0–100: rows a query kept per row scanned. */
  readEfficiency: z.number(),
  /** Block I/O wait as a share of statement execution time, 0–100. */
  ioShare: z.number(),
  tempFiles: z.number(),
  tempBytes: z.number(),
  walBytes: z.number(),
  rollbackRate: z.number(),
  deadlocks: z.number(),
  workMemKb: z.number(),
  byType: z.array(z.object({ label: z.string(), timeMs: z.number(), calls: z.number() })),
  top: z.array(statementSchema),
  /** Share of time held by the three heaviest statements, 0–100. */
  top3Share: z.number(),
  sessions: sessionSummarySchema,
});
export type Overview = z.infer<typeof overviewSchema>;

export const healthSummarySchema = z.object({
  critical: z.number(),
  warnings: z.number(),
  info: z.number(),
  healthy: z.number(),
  /** Bytes freed by dropping duplicate + never-scanned indexes. */
  reclaimableBytes: z.number(),
  /** Bytes a REINDEX of the fragmented indexes would give back (estimate). */
  reindexBytes: z.number(),
  /** Bytes held by dead tuples (exact when pgstattuple is on). */
  deadBytes: z.number(),
  /** Whether the bloat numbers came from pgstattuple or pg_stat estimates. */
  exact: z.boolean(),
});
