/**
 * The Health view's rules: pure functions from probe output to findings.
 *
 * Each rule owns its threshold and its remediation and prints the numbers it
 * decided on, so nothing in the tab is a verdict without evidence. The
 * checklist is the Heroku pg-extras / PgHero / Supabase Advisors one; the
 * thresholds cite where they come from. Nothing here runs SQL: the `sql` on a
 * finding is shown to the operator, who runs it.
 */
import type { HealthProbe, TableStat } from "./probe-types";
import type { Finding, Statement } from "./schema";

import { autovacuumTrigger } from "./derive";
import { fmtBytes, fmtMs, fmtNum, short } from "./findings-format";
import { duplicateIndexes, indexFindings, isFragmented, isUnused } from "./findings-indexes";

export { duplicateIndexes } from "./findings-indexes";

function vacuumFindings(
  tables: TableStat[],
  settings: Record<string, string>,
  nowMs: number,
): Finding[] {
  const out: Finding[] = [];
  for (const t of tables) {
    const trigger = autovacuumTrigger(t, settings);
    if (t.deadTuples <= trigger || t.deadTuples < 1000) continue;
    const off = t.autovacuumEnabled === false;
    const estPct = (100 * t.deadTuples) / Math.max(1, t.liveTuples + t.deadTuples);
    const since =
      t.lastAutovacuumMs === null
        ? "never"
        : `${Math.round((nowMs - t.lastAutovacuumMs) / 60_000)} min ago`;
    out.push({
      id: `vacuum:${t.name}`,
      level: off ? "critical" : "warning",
      group: "vacuum",
      title: off
        ? "Autovacuum disabled on a table that needs it"
        : "Dead tuples above the autovacuum trigger",
      object: t.name,
      why: `${fmtNum(t.deadTuples)} dead of ${fmtNum(t.liveTuples + t.deadTuples)} tuples (${estPct.toFixed(1)}% by pg_stat estimate${t.deadPctExact !== null ? `; pgstattuple says ${t.deadPctExact.toFixed(1)}% exact` : ""}). Trigger is ${fmtNum(trigger)} (${settings.autovacuum_vacuum_scale_factor ?? "0.2"} × live + ${settings.autovacuum_vacuum_threshold ?? "50"}). Last autovacuum ${since}.${off ? " reloptions carry autovacuum_enabled=false, so it will never run." : ""}`,
      evidence: [
        { label: "n_dead_tup", value: fmtNum(t.deadTuples) },
        { label: "n_live_tup", value: fmtNum(t.liveTuples) },
        { label: "table size", value: fmtBytes(t.tableBytes) },
      ],
      sql: off
        ? `ALTER TABLE ${t.name} RESET (autovacuum_enabled);\nVACUUM (ANALYZE) ${t.name};`
        : `VACUUM (ANALYZE) ${t.name};`,
      metric: { value: `${Math.round(t.deadPctExact ?? estPct)}%`, label: "dead" },
      queryId: null,
    });
  }
  return out;
}

function queryFindings(
  statements: Statement[],
  tables: TableStat[],
  db: HealthProbe["db"],
): Finding[] {
  const out: Finding[] = [];
  const big = tables.filter(
    (t) =>
      t.liveTuples > 10_000 && t.seqScan > 50 && t.seqTupRead / Math.max(1, t.seqScan) > 10_000,
  );
  for (const t of big.sort((a, b) => b.seqTupRead - a.seqTupRead)) {
    const readers = statements.filter((s) => s.tables.includes(t.name) && s.kind === "read");
    const pattern = readers.find((s) => s.flags.some((f) => f.code === "seq_scan"));
    const culprit = pattern ?? readers[0] ?? null;
    out.push({
      id: `seqscan:${t.name}`,
      level: "warning",
      group: "queries",
      title: "Sequential scans on a large table",
      object: t.name,
      why: `${fmtNum(t.seqScan)} sequential scans read ${fmtNum(t.seqTupRead)} rows (${fmtNum(t.seqTupRead / t.seqScan)} per scan) against ${fmtNum(t.idxScan)} index scans.${pattern ? " The heaviest is an unanchored pattern match: a btree cannot serve it, pg_trgm with a GIN index can." : culprit ? ` The heaviest reader is the ${fmtMs(culprit.meanMs)}-mean statement below.` : ""}`,
      evidence: culprit
        ? [
            { label: "statement", value: short(culprit.query, 160) },
            { label: "calls", value: fmtNum(culprit.calls) },
            { label: "mean", value: fmtMs(culprit.meanMs) },
            { label: "rows", value: fmtNum(t.liveTuples) },
          ]
        : [{ label: "rows", value: fmtNum(t.liveTuples) }],
      sql: pattern
        ? `CREATE EXTENSION IF NOT EXISTS pg_trgm;\n-- then a GIN index on the searched column, e.g.\n-- CREATE INDEX CONCURRENTLY ${t.name}_<column>_trgm_idx ON ${t.name} USING gin (<column> gin_trgm_ops);`
        : null,
      metric: { value: fmtNum(t.seqScan), label: "seq scans" },
      queryId: culprit?.queryId ?? null,
    });
  }
  // PgHero's rule: slow means BOTH ≥ 20 ms mean AND ≥ 100 calls.
  for (const s of statements.filter((x) => x.meanMs >= 20 && x.calls >= 100)) {
    const erratic = s.flags.some((f) => f.code === "erratic");
    out.push({
      id: `slow:${s.queryId}`,
      level: "warning",
      group: "queries",
      title: "Slow statement (mean ≥ 20 ms over ≥ 100 calls)",
      object: short(s.query),
      why: erratic
        ? `Mean ${fmtMs(s.meanMs)} but max ${fmtMs(s.maxMs)} and stddev ${fmtMs(s.stddevMs)}: the typical call is fast and a few waited on a lock. The number to fix is the wait, not the plan.`
        : `Mean ${fmtMs(s.meanMs)} over ${fmtNum(s.calls)} calls, ${s.pctTime}% of all statement time.`,
      evidence: [
        { label: "calls", value: fmtNum(s.calls) },
        { label: "mean", value: fmtMs(s.meanMs) },
        { label: "max", value: fmtMs(s.maxMs) },
        { label: "share of time", value: `${s.pctTime}%` },
      ],
      sql: null,
      metric: { value: fmtMs(s.meanMs), label: "mean" },
      queryId: s.queryId,
    });
  }
  for (const s of statements.filter((x) => x.tempWritten > 0)) {
    out.push({
      id: `temp:${s.queryId}`,
      level: "info",
      group: "queries",
      title: "Statement spills to temp files",
      object: short(s.query),
      why: `${fmtBytes(s.tempWritten * 8192)} written to temp across ${fmtNum(s.calls)} calls; work_mem is ${db.settings.work_mem ?? "?"} kB. Database-wide: ${db.tempFiles} temp files, ${fmtBytes(db.tempBytes)}.`,
      evidence: [
        { label: "temp_blks_written", value: fmtNum(s.tempWritten) },
        { label: "mean", value: fmtMs(s.meanMs) },
      ],
      sql: "-- per session or per role, not globally:\nSET work_mem = '16MB';",
      metric: { value: fmtBytes(s.tempWritten * 8192), label: "temp" },
      queryId: s.queryId,
    });
  }
  return out;
}

function activityFindings(probe: HealthProbe): Finding[] {
  const out: Finding[] = [];
  const timeout = probe.db.settings.idle_in_transaction_session_timeout ?? "0";
  for (const b of probe.activity.sessions.filter((s) => s.blockedBy.length > 0)) {
    const blocker = probe.activity.sessions.find((s) => s.pid === b.blockedBy[0]);
    out.push({
      id: `lock:${b.pid}`,
      level: "critical",
      group: "activity",
      title: "Lock wait right now",
      object: `${b.applicationName || b.user} · pid ${b.pid}`,
      why: `Waiting ${(b.querySecs ?? 0).toFixed(1)} s on ${b.waitEventType ?? "?"}/${b.waitEvent ?? "?"} held by pid ${b.blockedBy[0]}${blocker ? ` (${blocker.applicationName || blocker.user}, ${blocker.state}${blocker.xactSecs !== null ? `, in transaction ${blocker.xactSecs.toFixed(1)} s` : ""})` : ""}. idle_in_transaction_session_timeout is ${timeout === "0" ? "off" : timeout}.`,
      evidence: [
        { label: "blocked statement", value: short(b.query, 160) },
        ...(blocker ? [{ label: "blocker statement", value: short(blocker.query, 160) }] : []),
      ],
      sql: `SELECT pg_cancel_backend(${b.blockedBy[0]});    -- cancel the blocker's statement\nSELECT pg_terminate_backend(${b.blockedBy[0]}); -- or end its session`,
      metric: { value: `${(b.querySecs ?? 0).toFixed(1)} s`, label: "waiting" },
      queryId: null,
    });
  }
  return out;
}

function settingFindings(db: HealthProbe["db"]): Finding[] {
  const s = db.settings;
  const cfg: { label: string; value: string }[] = [];
  if ((s.log_min_duration_statement ?? "-1") === "-1")
    cfg.push({ label: "log_min_duration_statement", value: "-1: slow statements are not logged" });
  if ((s.idle_in_transaction_session_timeout ?? "0") === "0")
    cfg.push({
      label: "idle_in_transaction_session_timeout",
      value: "0: an idle transaction can hold locks forever",
    });
  if ((s.statement_timeout ?? "0") === "0")
    cfg.push({ label: "statement_timeout", value: "0: a runaway statement is never cancelled" });
  if (cfg.length === 0) return [];
  return [
    {
      id: "guardrails",
      level: "info",
      group: "settings",
      title: "Guard rails are off",
      object: cfg.map((c) => c.label).join(", "),
      why: "None of these change how the database performs; each changes how loudly it fails. Set them per database or per role rather than globally.",
      evidence: cfg,
      sql: "ALTER DATABASE current_database SET idle_in_transaction_session_timeout = '5min';\nALTER DATABASE current_database SET log_min_duration_statement = '500ms';",
      metric: { value: `${cfg.length}`, label: "settings" },
      queryId: null,
    },
  ];
}

function healthyFindings(probe: HealthProbe): Finding[] {
  const { db } = probe;
  const hit = (100 * db.blksHit) / Math.max(1, db.blksHit + db.blksRead);
  const max = db.settings.max_connections ?? "?";
  return [
    {
      id: "cache",
      level: hit < 99 ? "warning" : "healthy",
      group: "cache",
      title: hit < 99 ? "Buffer cache under 99%" : "Buffer cache is hot",
      object: `${hit.toFixed(2)}% hit`,
      why: `${fmtNum(db.blksHit)} hits vs ${fmtNum(db.blksRead)} disk reads since stats reset. shared_buffers is ${fmtBytes(Number(db.settings.shared_buffers ?? "16384") * 8192)}. Below 99% on a read-heavy database is when to grow it.`,
      evidence: [],
      sql: null,
      metric: { value: `${hit.toFixed(2)}%`, label: "hit ratio" },
      queryId: null,
    },
    {
      id: "connections",
      level: db.numbackends > 0.8 * Number(max) ? "warning" : "healthy",
      group: "connections",
      title: "Connections",
      object: `${db.numbackends} of ${max}`,
      why: `${db.deadlocks} deadlocks since reset.`,
      evidence: [],
      sql: null,
      metric: { value: `${db.numbackends}/${max}`, label: "in use" },
      queryId: null,
    },
  ];
}

const RANK: Record<Finding["level"], number> = { critical: 0, warning: 1, info: 2, healthy: 3 };

/** Every rule, ordered critical → healthy. `nowMs` is the database's clock. */
export function findings(probe: HealthProbe, statements: Statement[], nowMs: number): Finding[] {
  return [
    ...indexFindings(probe.indexes, probe.statsResetMs, nowMs),
    ...activityFindings(probe),
    ...vacuumFindings(probe.tables, probe.db.settings, nowMs),
    ...queryFindings(statements, probe.tables, probe.db),
    ...settingFindings(probe.db),
    ...healthyFindings(probe),
  ].sort((a, b) => RANK[a.level] - RANK[b.level]);
}

/** The one-line summary above the list: counts and what the fixes recover. */
export function healthSummary(list: Finding[], probe: HealthProbe) {
  const dup = duplicateIndexes(probe.indexes);
  const reclaimable = probe.indexes
    .filter((i) => dup.has(i.name) || isUnused(i, dup))
    .reduce((a, i) => a + i.bytes, 0);
  const reindex = probe.indexes
    .filter(isFragmented)
    .reduce((a, i) => a + i.bytes * (1 - (i.leafDensity ?? 90) / 90), 0);
  const dead = probe.tables.reduce((a, t) => {
    const pct = t.deadPctExact ?? (100 * t.deadTuples) / Math.max(1, t.liveTuples + t.deadTuples);
    return a + (t.tableBytes * pct) / 100;
  }, 0);
  return {
    critical: list.filter((f) => f.level === "critical").length,
    warnings: list.filter((f) => f.level === "warning").length,
    info: list.filter((f) => f.level === "info").length,
    healthy: list.filter((f) => f.level === "healthy").length,
    reclaimableBytes: Math.round(reclaimable),
    reindexBytes: Math.round(Math.max(0, reindex)),
    deadBytes: Math.round(dead),
    exact: probe.bloatExact,
  };
}
