/**
 * Pure derivations over probe output: the statement rows the tab renders, and
 * the Overview's numbers. No I/O, no dates, no rounding beyond what a wire
 * number needs; every input is a fixture-able plain object.
 */
import type { DatabaseStats, StatementSample, TableStat } from "./probe-types";
import type { Overview, Session, Statement } from "./schema";

const TABLE_REF = /(?:\bFROM|\bJOIN|\bUPDATE|\bINTO|\bDELETE\s+FROM)\s+"?([a-z_][a-z0-9_]*)"?/gi;

/** Statements are `read` / `write` / `other` by their first keyword. */
export function statementKind(query: string): Statement["kind"] {
  const head = /^\s*(\w+)/.exec(query)?.[1]?.toUpperCase();
  if (head === "SELECT" || head === "WITH") return "read";
  if (head === "INSERT" || head === "UPDATE" || head === "DELETE" || head === "MERGE") {
    return "write";
  }
  return "other";
}

/** Tables the text names, de-duplicated, lower-cased. Best effort by regex:
 *  honest enough for a filter chip, never used for authorization. */
export function tablesIn(query: string): string[] {
  const out = new Set<string>();
  for (const m of query.matchAll(TABLE_REF)) {
    const name = m[1];
    if (name) out.add(name.toLowerCase());
  }
  return [...out];
}

function round(n: number, places = 2): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

function flagsFor(s: StatementSample, workMemKb: number, cv: number): Statement["flags"] {
  const flags: Statement["flags"] = [];
  const hitRatio = ratio(s.sharedHit, s.sharedHit + s.sharedRead);
  if (s.tempWritten > 0) {
    flags.push({
      code: "temp",
      level: "warning",
      detail: `${Math.round((s.tempWritten * 8192) / 1024)} KB spilled to temp files: a sort or hash exceeded work_mem (${workMemKb} kB)`,
    });
  }
  if (hitRatio < 95 && s.sharedRead > 100) {
    flags.push({
      code: "cold",
      level: "warning",
      detail: `${round(hitRatio, 1)}% buffer hit: this statement reads from disk`,
    });
  }
  if (cv > 3 && s.calls >= 20) {
    flags.push({
      code: "erratic",
      level: "warning",
      detail: `stddev ${round(s.stddevExecMs, 1)} ms against a ${round(s.meanExecMs, 1)} ms mean: a few calls waited on something, look for lock waits before plans`,
    });
  }
  if (/\bI?LIKE\s+\$\d+/i.test(s.query)) {
    flags.push({
      code: "seq_scan",
      level: "warning",
      detail: "an unanchored pattern match cannot use a btree index; pg_trgm with a GIN index can",
    });
  }
  if (s.walBytes > 1_000_000) {
    flags.push({
      code: "wal",
      level: "info",
      detail: `${Math.round(s.walBytes / 1_048_576)} MB of WAL generated`,
    });
  }
  return flags;
}

function ratio(part: number, whole: number): number {
  return whole > 0 ? (100 * part) / whole : 100;
}

/** The wire rows, sorted by share of time. Filters nothing: the caller
 *  already excluded the tab's own probes at the SQL level. */
export function deriveStatements(samples: StatementSample[], db: DatabaseStats): Statement[] {
  const totalTime = samples.reduce((a, s) => a + s.totalExecMs, 0);
  const totalCalls = samples.reduce((a, s) => a + s.calls, 0);
  const workMemKb = Number(db.settings.work_mem ?? "4096");
  return samples
    .map((s): Statement => {
      const cv = s.meanExecMs > 0 ? s.stddevExecMs / s.meanExecMs : 0;
      return {
        queryId: s.queryId,
        query: s.query,
        kind: statementKind(s.query),
        tables: tablesIn(s.query),
        calls: s.calls,
        rows: s.rows,
        totalMs: round(s.totalExecMs, 3),
        meanMs: round(s.meanExecMs, 3),
        minMs: round(s.minExecMs, 3),
        maxMs: round(s.maxExecMs, 3),
        stddevMs: round(s.stddevExecMs, 3),
        planMs: round(s.totalPlanMs, 3),
        sharedHit: s.sharedHit,
        sharedRead: s.sharedRead,
        sharedDirtied: s.sharedDirtied,
        sharedWritten: s.sharedWritten,
        tempRead: s.tempRead,
        tempWritten: s.tempWritten,
        ioMs: round(s.ioMs, 3),
        walBytes: s.walBytes,
        pctTime: totalTime > 0 ? round((100 * s.totalExecMs) / totalTime) : 0,
        pctCalls: totalCalls > 0 ? round((100 * s.calls) / totalCalls) : 0,
        hitRatio: round(ratio(s.sharedHit, s.sharedHit + s.sharedRead), 1),
        rowsPerCall: s.calls > 0 ? round(s.rows / s.calls, 1) : 0,
        flags: flagsFor(s, workMemKb, cv),
        minmaxSinceMs: s.minmaxSinceMs,
      };
    })
    .sort((a, b) => b.totalMs - a.totalMs);
}

function typeLabel(query: string): string {
  const head = /^\s*(\w+)/.exec(query)?.[1]?.toUpperCase() ?? "OTHER";
  return ["SELECT", "INSERT", "UPDATE", "DELETE", "WITH"].includes(head) ? head : "OTHER";
}

export function summarizeSessions(sessions: Session[]): Overview["sessions"] {
  const open = sessions.map((s) => s.xactSecs).filter((x): x is number => x !== null);
  return {
    active: sessions.filter((s) => s.state === "active").length,
    idle: sessions.filter((s) => s.state === "idle").length,
    idleInTransaction: sessions.filter((s) => s.state.startsWith("idle in transaction")).length,
    blocked: sessions.filter((s) => s.blockedBy.length > 0).length,
    oldestTransactionSecs: open.length > 0 ? round(Math.max(...open), 1) : null,
  };
}

export function deriveOverview(input: {
  statements: Statement[];
  db: DatabaseStats;
  sessions: Session[];
  indexBlksHit: number;
  indexBlksRead: number;
  statsResetMs: number | null;
}): Overview {
  const { statements, db } = input;
  const timeMs = statements.reduce((a, s) => a + s.totalMs, 0);
  const calls = statements.reduce((a, s) => a + s.calls, 0);
  const ioMs = statements.reduce((a, s) => a + s.ioMs, 0);
  const byType = new Map<string, { timeMs: number; calls: number }>();
  for (const s of statements) {
    const label = typeLabel(s.query);
    const cur = byType.get(label) ?? { timeMs: 0, calls: 0 };
    byType.set(label, { timeMs: cur.timeMs + s.totalMs, calls: cur.calls + s.calls });
  }
  const top3 = statements.slice(0, 3).reduce((a, s) => a + s.pctTime, 0);
  return {
    statsResetMs: input.statsResetMs,
    totals: { timeMs: round(timeMs, 1), calls, statements: statements.length },
    meanMs: calls > 0 ? round(timeMs / calls, 3) : 0,
    cacheHit: round(ratio(db.blksHit, db.blksHit + db.blksRead)),
    indexHit: round(ratio(input.indexBlksHit, input.indexBlksHit + input.indexBlksRead)),
    diskReads: db.blksRead,
    readEfficiency: round(db.tupReturned > 0 ? (100 * db.tupFetched) / db.tupReturned : 100, 1),
    ioShare: round(timeMs > 0 ? (100 * ioMs) / timeMs : 0),
    tempFiles: db.tempFiles,
    tempBytes: db.tempBytes,
    walBytes: statements.reduce((a, s) => a + s.walBytes, 0),
    rollbackRate: round(ratio(db.xactRollback, db.xactCommit + db.xactRollback)),
    deadlocks: db.deadlocks,
    workMemKb: Number(db.settings.work_mem ?? "4096"),
    byType: [...byType.entries()]
      .map(([label, v]) => ({ label, timeMs: round(v.timeMs, 1), calls: v.calls }))
      .sort((a, b) => b.timeMs - a.timeMs),
    top: statements.slice(0, 5),
    top3Share: round(Math.min(100, top3), 1),
    sessions: summarizeSessions(input.sessions),
  };
}

/** The autovacuum trigger for a table: scale factor × live tuples + threshold,
 *  from the server's settings (per-table reloptions are rare; ignored). */
export function autovacuumTrigger(table: TableStat, settings: Record<string, string>): number {
  const scale = Number(settings.autovacuum_vacuum_scale_factor ?? "0.2");
  const threshold = Number(settings.autovacuum_vacuum_threshold ?? "50");
  return scale * table.liveTuples + threshold;
}
