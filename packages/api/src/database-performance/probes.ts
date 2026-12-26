/**
 * The catalog reads behind the Queries tab, over a workbench connection.
 *
 * Every statement is tagged `otterdeploy:probe` so pg_stat_statements can be
 * asked to leave the tab's own traffic out of the table it draws. Numbers are
 * cast to float8 in SQL so the driver hands back JS numbers; timestamps come
 * back as epoch milliseconds from the database's own clock, never as a
 * `Date`. Rows are parsed, not cast.
 */
import { Temporal } from "@otterdeploy/shared/temporal";
import { Result } from "better-result";
import * as z from "zod";

import type { Connection } from "../data";
import type { ActivitySample, DatabaseStats, StatementSample } from "./probe-types";

import { runOnConnection } from "../data/pool";
import { sessionSchema } from "./schema";

const TAG = "/* otterdeploy:probe */";
const NOT_OURS = "query NOT LIKE '%otterdeploy:probe%'";

export async function rows<T extends z.ZodType>(
  connection: Connection,
  schema: T,
  text: string,
  params: unknown[] = [],
): Promise<z.infer<T>[]> {
  const out = await runOnConnection(connection, (sql) => sql.unsafe(`${TAG} ${text}`, params), {
    trustedRead: true,
  });
  return z.array(schema).parse(out);
}

const statusRow = z.object({
  preload: z.string(),
  track_io: z.string(),
  version: z.string(),
  ext: z.boolean(),
  bloat: z.boolean(),
});

export async function probeStatus(connection: Connection) {
  const [row] = await rows(
    connection,
    statusRow,
    `SELECT current_setting('shared_preload_libraries') AS preload,
            current_setting('track_io_timing') AS track_io,
            current_setting('server_version') AS version,
            EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS ext,
            EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgstattuple') AS bloat`,
  );
  const preloaded = /(^|,)\s*pg_stat_statements\s*(,|$)/.test(row?.preload ?? "");
  const extension = row?.ext ?? false;
  return {
    preloaded,
    extension,
    bloatExact: row?.bloat ?? false,
    trackIoTiming: row?.track_io === "on",
    serverVersion: row?.version ?? "",
    enabled: preloaded && extension,
  };
}

const msRow = z.object({ ms: z.number().nullable() });

export async function probeStatsReset(connection: Connection): Promise<number | null> {
  const [row] = await rows(
    connection,
    msRow,
    "SELECT round(extract(epoch FROM stats_reset) * 1000)::float8 AS ms FROM pg_stat_statements_info",
  );
  return row?.ms ?? null;
}

/** pg_stat_statements as JSON per row: PG13–18 renamed several columns and a
 *  fixed column list would pin us to one major. Picked by name with fallbacks. */
const jsonRow = z.object({ row: z.record(z.string(), z.unknown()) });

function num(r: Record<string, unknown>, ...keys: string[]): number {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}

function epochMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Result.try({
    try: () => Temporal.Instant.from(value).epochMilliseconds,
    catch: () => null,
  });
  return parsed.isOk() ? parsed.value : null;
}

export async function probeStatements(
  connection: Connection,
  limit: number,
): Promise<StatementSample[]> {
  const out = await rows(
    connection,
    jsonRow,
    `SELECT to_jsonb(s) AS row
       FROM pg_stat_statements s
      WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND s.toplevel
        AND s.${NOT_OURS}
        -- pg_stat_statements strips leading comments during normalization
        -- (pg_stat_activity does not), so the tag alone cannot hide this
        -- tab's own reads. Catalog-statistics traffic — ours and the
        -- workbench's introspection — is monitoring, not application load.
        AND s.query !~* '(pg_stat_|pg_catalog\\.|information_schema)' 
      ORDER BY s.total_exec_time DESC
      LIMIT $1`,
    [limit],
  );
  return out.map(({ row: r }) => ({
    queryId:
      typeof r.queryid === "number" || typeof r.queryid === "string" ? String(r.queryid) : "",
    query: typeof r.query === "string" ? r.query : "",
    calls: num(r, "calls"),
    rows: num(r, "rows"),
    totalExecMs: num(r, "total_exec_time", "total_time"),
    meanExecMs: num(r, "mean_exec_time", "mean_time"),
    minExecMs: num(r, "min_exec_time", "min_time"),
    maxExecMs: num(r, "max_exec_time", "max_time"),
    stddevExecMs: num(r, "stddev_exec_time", "stddev_time"),
    totalPlanMs: num(r, "total_plan_time"),
    sharedHit: num(r, "shared_blks_hit"),
    sharedRead: num(r, "shared_blks_read"),
    sharedDirtied: num(r, "shared_blks_dirtied"),
    sharedWritten: num(r, "shared_blks_written"),
    tempRead: num(r, "temp_blks_read"),
    tempWritten: num(r, "temp_blks_written"),
    ioMs:
      num(r, "shared_blk_read_time", "blk_read_time") +
      num(r, "shared_blk_write_time", "blk_write_time") +
      num(r, "temp_blk_read_time") +
      num(r, "temp_blk_write_time"),
    walBytes: num(r, "wal_bytes"),
    minmaxSinceMs: epochMs(r.minmax_stats_since),
  }));
}

const SETTINGS = [
  "shared_preload_libraries",
  "track_io_timing",
  "max_connections",
  "shared_buffers",
  "work_mem",
  "autovacuum",
  "autovacuum_vacuum_scale_factor",
  "autovacuum_vacuum_threshold",
  "log_min_duration_statement",
  "idle_in_transaction_session_timeout",
  "statement_timeout",
];

const dbRow = z.object({
  numbackends: z.number(),
  xact_commit: z.number(),
  xact_rollback: z.number(),
  blks_read: z.number(),
  blks_hit: z.number(),
  tup_returned: z.number(),
  tup_fetched: z.number(),
  temp_files: z.number(),
  temp_bytes: z.number(),
  deadlocks: z.number(),
  size_bytes: z.number(),
  settings: z.record(z.string(), z.string()),
});

export async function probeDatabase(connection: Connection): Promise<DatabaseStats> {
  const [d] = await rows(
    connection,
    dbRow,
    `SELECT d.numbackends::float8, d.xact_commit::float8, d.xact_rollback::float8,
            d.blks_read::float8, d.blks_hit::float8, d.tup_returned::float8, d.tup_fetched::float8,
            d.temp_files::float8, d.temp_bytes::float8, d.deadlocks::float8,
            pg_database_size(current_database())::float8 AS size_bytes,
            (SELECT jsonb_object_agg(name, setting) FROM pg_settings WHERE name = ANY(string_to_array($1, chr(10)))) AS settings
       FROM pg_stat_database d
      WHERE d.datname = current_database()`,
    // Bun's driver has no array parameter serialization; newline-joined +
    // string_to_array keeps it one bound parameter (setting names never
    // contain newlines).
    [SETTINGS.join("\n")],
  );
  if (!d) throw new Error("pg_stat_database has no row for the current database");
  return {
    numbackends: d.numbackends,
    xactCommit: d.xact_commit,
    xactRollback: d.xact_rollback,
    blksRead: d.blks_read,
    blksHit: d.blks_hit,
    tupReturned: d.tup_returned,
    tupFetched: d.tup_fetched,
    tempFiles: d.temp_files,
    tempBytes: d.temp_bytes,
    deadlocks: d.deadlocks,
    sizeBytes: d.size_bytes,
    settings: d.settings,
  };
}

const activityRow = z.object({
  now_ms: z.number(),
  pid: z.number(),
  app: z.string(),
  usr: z.string(),
  addr: z.string().nullable(),
  state: z.string(),
  wait_event_type: z.string().nullable(),
  wait_event: z.string().nullable(),
  query_secs: z.number().nullable(),
  xact_secs: z.number().nullable(),
  blocked_by: z.string().nullable(),
  query: z.string(),
});

export async function probeActivity(connection: Connection): Promise<ActivitySample> {
  // The clock is its own read: with no foreign sessions the list is empty,
  // and a sampled-at of "row zero or nothing" turns into epoch 0 in the UI.
  const [clock] = await rows(
    connection,
    msRow,
    "SELECT round(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms",
  );
  const out = await rows(
    connection,
    activityRow,
    `SELECT round(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms,
            pid::float8, coalesce(application_name, '') AS app, coalesce(usename, '') AS usr,
            host(client_addr) AS addr, coalesce(state, '') AS state, wait_event_type, wait_event,
            (CASE WHEN state = 'active' THEN extract(epoch FROM clock_timestamp() - query_start) END)::float8 AS query_secs,
            extract(epoch FROM clock_timestamp() - xact_start)::float8 AS xact_secs,
            array_to_string(pg_blocking_pids(pid), ',') AS blocked_by,
            left(coalesce(query, ''), 2000) AS query
       FROM pg_stat_activity
      WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND ${NOT_OURS}
      ORDER BY query_start NULLS LAST`,
  );
  const sessions = out.map((r) =>
    sessionSchema.parse({
      pid: r.pid,
      applicationName: r.app,
      user: r.usr,
      clientAddr: r.addr,
      state: r.state,
      waitEventType: r.wait_event_type,
      waitEvent: r.wait_event,
      querySecs: r.query_secs,
      xactSecs: r.xact_secs,
      blockedBy: (r.blocked_by ?? "")
        .split(",")
        .filter((s) => s !== "")
        .map(Number),
      query: r.query,
    }),
  );
  return { sampledAtMs: clock?.ms ?? 0, sessions };
}

/** Statements that change server state, over a read-write connection. */
export async function runControl(
  connection: Connection,
  text: string,
  params: unknown[] = [],
): Promise<void> {
  await runOnConnection<unknown>(connection, (sql) => sql.unsafe(`${TAG} ${text}`, params));
}
