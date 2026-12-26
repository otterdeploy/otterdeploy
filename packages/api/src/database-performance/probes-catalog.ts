/**
 * The catalog half of the probes: user tables and indexes, with the exact
 * bloat numbers pgstattuple adds when it is installed. Split from probes.ts
 * for length; same connection, same tagging, same parse-not-cast rule.
 */
import * as z from "zod";

import type { Connection } from "../data";
import type { IndexStat, TableStat } from "./probe-types";

import { rows } from "./probes";

const tableRow = z.object({
  relname: z.string(),
  seq_scan: z.number(),
  seq_tup_read: z.number(),
  idx_scan: z.number(),
  n_live_tup: z.number(),
  n_dead_tup: z.number(),
  n_mod_since_analyze: z.number(),
  last_autovacuum_ms: z.number().nullable(),
  last_vacuum_ms: z.number().nullable(),
  last_analyze_ms: z.number().nullable(),
  table_bytes: z.number(),
  index_bytes: z.number(),
  total_bytes: z.number(),
  autovacuum_enabled: z.string().nullable(),
  heap_blks_hit: z.number(),
  heap_blks_read: z.number(),
  dead_pct_exact: z.number().nullable(),
});

/** User tables by size. With pgstattuple, the top tables carry an exact
 *  dead-tuple share from `pgstattuple_approx` (visibility-map based: cheap). */
export async function probeTables(connection: Connection, exact: boolean): Promise<TableStat[]> {
  const deadExpr = exact
    ? "(CASE WHEN pg_table_size(s.relid) > 1048576 AND row_number() OVER (ORDER BY pg_total_relation_size(s.relid) DESC) <= 12 THEN (pgstattuple_approx(s.relid)).dead_tuple_percent END)::float8"
    : "NULL::float8";
  const out = await rows(
    connection,
    tableRow,
    `SELECT s.relname, s.seq_scan::float8, s.seq_tup_read::float8, coalesce(s.idx_scan, 0)::float8 AS idx_scan,
            s.n_live_tup::float8, s.n_dead_tup::float8, s.n_mod_since_analyze::float8,
            round(extract(epoch FROM s.last_autovacuum) * 1000)::float8 AS last_autovacuum_ms,
            round(extract(epoch FROM s.last_vacuum) * 1000)::float8 AS last_vacuum_ms,
            round(extract(epoch FROM greatest(s.last_analyze, s.last_autoanalyze)) * 1000)::float8 AS last_analyze_ms,
            pg_table_size(s.relid)::float8 AS table_bytes, pg_indexes_size(s.relid)::float8 AS index_bytes,
            pg_total_relation_size(s.relid)::float8 AS total_bytes,
            (SELECT option_value FROM pg_options_to_table(c.reloptions) WHERE option_name = 'autovacuum_enabled') AS autovacuum_enabled,
            coalesce(io.heap_blks_hit, 0)::float8 AS heap_blks_hit, coalesce(io.heap_blks_read, 0)::float8 AS heap_blks_read,
            ${deadExpr} AS dead_pct_exact
       FROM pg_stat_user_tables s
       JOIN pg_class c ON c.oid = s.relid
       LEFT JOIN pg_statio_user_tables io ON io.relid = s.relid
      WHERE c.relkind = 'r'
      ORDER BY pg_total_relation_size(s.relid) DESC
      LIMIT 200`,
  );
  return out.map((r) => ({
    name: r.relname,
    seqScan: r.seq_scan,
    seqTupRead: r.seq_tup_read,
    idxScan: r.idx_scan,
    liveTuples: r.n_live_tup,
    deadTuples: r.n_dead_tup,
    modSinceAnalyze: r.n_mod_since_analyze,
    lastAutovacuumMs: r.last_autovacuum_ms,
    lastVacuumMs: r.last_vacuum_ms,
    lastAnalyzeMs: r.last_analyze_ms,
    tableBytes: r.table_bytes,
    indexBytes: r.index_bytes,
    totalBytes: r.total_bytes,
    autovacuumEnabled:
      r.autovacuum_enabled === null ? null : !/^(false|off|0)$/i.test(r.autovacuum_enabled),
    heapHit: r.heap_blks_hit,
    heapRead: r.heap_blks_read,
    deadPctExact: r.dead_pct_exact,
  }));
}

const indexRow = z.object({
  tbl: z.string(),
  name: z.string(),
  idx_scan: z.number(),
  bytes: z.number(),
  valid: z.boolean(),
  uniq: z.boolean(),
  prim: z.boolean(),
  indkey: z.string(),
  def: z.string(),
  hit: z.number(),
  rd: z.number(),
  btree: z.boolean(),
});
const indexHealthRow = z.object({
  name: z.string(),
  density: z.number().nullable(),
  fragmentation: z.number().nullable(),
});

/** User indexes by size. With pgstattuple, btree indexes between 1 MB and
 *  512 MB (the biggest twenty) carry `pgstatindex` numbers; it reads the
 *  whole index, which is why the size cap and the Health view's slow cadence. */
export async function probeIndexes(connection: Connection, exact: boolean): Promise<IndexStat[]> {
  const out = await rows(
    connection,
    indexRow,
    `SELECT s.relname AS tbl, s.indexrelname AS name, coalesce(s.idx_scan, 0)::float8 AS idx_scan,
            pg_relation_size(s.indexrelid)::float8 AS bytes, i.indisvalid AS valid, i.indisunique AS uniq,
            i.indisprimary AS prim, i.indkey::text AS indkey, pg_get_indexdef(s.indexrelid) AS def,
            coalesce(io.idx_blks_hit, 0)::float8 AS hit, coalesce(io.idx_blks_read, 0)::float8 AS rd,
            (am.amname = 'btree') AS btree
       FROM pg_stat_user_indexes s
       JOIN pg_index i ON i.indexrelid = s.indexrelid
       JOIN pg_class c ON c.oid = s.indexrelid
       JOIN pg_am am ON am.oid = c.relam
       LEFT JOIN pg_statio_user_indexes io ON io.indexrelid = s.indexrelid
      ORDER BY pg_relation_size(s.indexrelid) DESC
      LIMIT 400`,
  );
  const health = new Map<string, z.infer<typeof indexHealthRow>>();
  const candidates = out
    .filter((i) => exact && i.valid && i.btree && i.bytes > 1_048_576 && i.bytes < 512 * 1_048_576)
    .slice(0, 20)
    .map((i) => i.name);
  if (candidates.length > 0) {
    const stats = await rows(
      connection,
      indexHealthRow,
      `SELECT c.relname AS name, (pgstatindex(c.oid)).avg_leaf_density::float8 AS density,
              (pgstatindex(c.oid)).leaf_fragmentation::float8 AS fragmentation
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = ANY(string_to_array($1, chr(10)))
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
      [candidates.join("\n")],
    );
    for (const s of stats) health.set(s.name, s);
  }
  return out.map((r) => ({
    table: r.tbl,
    name: r.name,
    idxScan: r.idx_scan,
    bytes: r.bytes,
    valid: r.valid,
    unique: r.uniq,
    primary: r.prim,
    indkey: r.indkey,
    definition: r.def,
    blksHit: r.hit,
    blksRead: r.rd,
    leafDensity: health.get(r.name)?.density ?? null,
    leafFragmentation: health.get(r.name)?.fragmentation ?? null,
  }));
}
