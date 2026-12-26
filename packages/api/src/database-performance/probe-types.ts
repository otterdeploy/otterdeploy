/**
 * What the probes return before anything is derived: the catalog views,
 * typed, with every number already a JS number. The rules (`findings.ts`) and
 * the derivations (`derive.ts`) are written against these so they can be unit
 * tested on fixtures without a database.
 */
import type { Session } from "./schema";

/** One row of pg_stat_statements, version-tolerant (PG15–18 column names). */
export interface StatementSample {
  queryId: string;
  query: string;
  calls: number;
  rows: number;
  totalExecMs: number;
  meanExecMs: number;
  minExecMs: number;
  maxExecMs: number;
  stddevExecMs: number;
  totalPlanMs: number;
  sharedHit: number;
  sharedRead: number;
  sharedDirtied: number;
  sharedWritten: number;
  tempRead: number;
  tempWritten: number;
  ioMs: number;
  walBytes: number;
  minmaxSinceMs: number | null;
}

/** pg_stat_database for the current database, plus the settings that matter. */
export interface DatabaseStats {
  numbackends: number;
  xactCommit: number;
  xactRollback: number;
  blksRead: number;
  blksHit: number;
  tupReturned: number;
  tupFetched: number;
  tempFiles: number;
  tempBytes: number;
  deadlocks: number;
  sizeBytes: number;
  settings: Record<string, string>;
}

export interface TableStat {
  name: string;
  seqScan: number;
  seqTupRead: number;
  idxScan: number;
  liveTuples: number;
  deadTuples: number;
  modSinceAnalyze: number;
  lastAutovacuumMs: number | null;
  lastVacuumMs: number | null;
  lastAnalyzeMs: number | null;
  tableBytes: number;
  indexBytes: number;
  totalBytes: number;
  /** `autovacuum_enabled` from reloptions; null when not set (inherits on). */
  autovacuumEnabled: boolean | null;
  heapHit: number;
  heapRead: number;
  /** pgstattuple's exact dead-tuple share, 0–100; null without the extension. */
  deadPctExact: number | null;
}

export interface IndexStat {
  table: string;
  name: string;
  idxScan: number;
  bytes: number;
  valid: boolean;
  unique: boolean;
  primary: boolean;
  /** pg_index.indkey as text ("3 5"): the key columns, for duplicate detection. */
  indkey: string;
  definition: string;
  blksHit: number;
  blksRead: number;
  /** pgstatindex, 0–100; null without the extension or for non-btree. */
  leafDensity: number | null;
  leafFragmentation: number | null;
}

export interface ActivitySample {
  sampledAtMs: number;
  sessions: Session[];
}

export interface HealthProbe {
  statements: StatementSample[];
  tables: TableStat[];
  indexes: IndexStat[];
  db: DatabaseStats;
  activity: ActivitySample;
  statsResetMs: number | null;
  bloatExact: boolean;
}
