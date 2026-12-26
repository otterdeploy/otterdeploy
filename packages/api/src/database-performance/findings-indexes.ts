/**
 * The index rules: invalid, fragmented, duplicate, never scanned. Thresholds
 * cite their source in the finding text; the summary in findings.ts reuses
 * the same predicates so "what this recovers" counts exactly what is listed.
 */
import type { IndexStat } from "./probe-types";
import type { Finding } from "./schema";

import { MB, SMALL_INDEX, fmtBytes, fmtNum } from "./findings-format";

/** Indexes whose key columns match an earlier valid index on the same table. */
export function duplicateIndexes(indexes: IndexStat[]): Map<string, string> {
  const seen = new Map<string, string>();
  const dup = new Map<string, string>();
  for (const i of indexes) {
    const key = `${i.table}|${i.indkey}`;
    const first = seen.get(key);
    if (first !== undefined && i.valid) dup.set(i.name, first);
    else if (first === undefined) seen.set(key, i.name);
  }
  return dup;
}

export const isFragmented = (i: IndexStat): boolean =>
  i.valid && i.leafFragmentation !== null && i.leafFragmentation > 50 && i.bytes > MB;
export const isUnused = (i: IndexStat, dup: Map<string, string>): boolean =>
  i.valid &&
  i.idxScan === 0 &&
  !i.primary &&
  !i.unique &&
  i.bytes >= SMALL_INDEX &&
  !dup.has(i.name);

function invalidIndexes(indexes: IndexStat[]): Finding[] {
  const out: Finding[] = [];
  for (const i of indexes.filter((x) => !x.valid)) {
    out.push({
      id: `invalid:${i.name}`,
      level: "critical",
      group: "indexes",
      title: "Invalid index",
      object: `${i.table}.${i.name}`,
      why: "A CREATE INDEX CONCURRENTLY failed part-way. The index exists, is maintained on every write, and is never used by the planner.",
      evidence: [
        { label: "definition", value: i.definition },
        { label: "size", value: fmtBytes(i.bytes) },
        { label: "indisvalid", value: "false" },
      ],
      sql: `DROP INDEX CONCURRENTLY ${i.name};\n-- or, if it should exist:\nREINDEX INDEX CONCURRENTLY ${i.name};`,
      metric: { value: "unusable", label: "by the planner" },
      queryId: null,
    });
  }
  return out;
}

function fragmentedIndexes(indexes: IndexStat[]): Finding[] {
  const out: Finding[] = [];
  for (const i of indexes.filter(isFragmented).sort((a, b) => b.bytes - a.bytes)) {
    out.push({
      id: `fragmented:${i.name}`,
      level: "warning",
      group: "indexes",
      title: "Fragmented index: reindex candidate",
      object: `${i.table}.${i.name}`,
      why: `pgstatindex: ${i.leafFragmentation}% leaf fragmentation, ${i.leafDensity}% average leaf density (a fresh btree is ~90%). Scans touch far more pages than they should. Community guidance is to act above ~30–50% bloat; REINDEX CONCURRENTLY takes no write lock but pins the xmin horizon while it runs.`,
      evidence: [
        { label: "size", value: fmtBytes(i.bytes) },
        { label: "scans since reset", value: fmtNum(i.idxScan) },
        { label: "definition", value: i.definition },
      ],
      sql: `REINDEX INDEX CONCURRENTLY ${i.name};`,
      metric: { value: `${Math.round(i.leafFragmentation ?? 0)}%`, label: "fragmented" },
      queryId: null,
    });
  }
  return out;
}

function duplicateFindings(indexes: IndexStat[]): Finding[] {
  const out: Finding[] = [];
  const dup = duplicateIndexes(indexes);
  const dups = indexes.filter((i) => dup.has(i.name));
  for (const i of dups.filter((x) => x.bytes >= SMALL_INDEX)) {
    const keeps = indexes.find((x) => x.name === dup.get(i.name));
    out.push({
      id: `duplicate:${i.name}`,
      level: "warning",
      group: "indexes",
      title: "Duplicate index",
      object: `${i.table}.${i.name}`,
      why: `Same key columns as ${dup.get(i.name)}. Every insert and update maintains both; the planner only ever needs one.`,
      evidence: [
        { label: "this", value: i.definition },
        { label: "keeps", value: keeps?.definition ?? dup.get(i.name) ?? "" },
        { label: "size", value: fmtBytes(i.bytes) },
        { label: "scans", value: fmtNum(i.idxScan) },
      ],
      sql: `DROP INDEX CONCURRENTLY ${i.name};`,
      metric: { value: fmtBytes(i.bytes), label: "duplicated" },
      queryId: null,
    });
  }
  const tiny = dups.filter((x) => x.bytes < SMALL_INDEX);
  if (tiny.length > 0) {
    out.push({
      id: "duplicate:small",
      level: "info",
      group: "indexes",
      title: `${tiny.length} duplicate ${tiny.length === 1 ? "index" : "indexes"} on small tables`,
      object: tiny.map((i) => i.name).join(", "),
      why: "Each is under 64 KB, so it costs nothing measurable today; it is still maintained on every write. Drop them when you next touch these tables.",
      evidence: tiny.map((i) => ({
        label: i.name,
        value: `duplicates ${dup.get(i.name)} on ${i.table}`,
      })),
      sql: tiny.map((i) => `DROP INDEX CONCURRENTLY ${i.name};`).join("\n"),
      metric: { value: fmtBytes(tiny.reduce((a, i) => a + i.bytes, 0)), label: "total" },
      queryId: null,
    });
  }
  return out;
}

function unusedIndexes(
  indexes: IndexStat[],
  statsResetMs: number | null,
  nowMs: number,
): Finding[] {
  const out: Finding[] = [];
  const dup = duplicateIndexes(indexes);
  const unused = indexes.filter((i) => isUnused(i, dup)).sort((a, b) => b.bytes - a.bytes);
  if (unused.length > 0) {
    const total = unused.reduce((a, i) => a + i.bytes, 0);
    const ageDays = statsResetMs === null ? null : (nowMs - statsResetMs) / 86_400_000;
    out.push({
      id: "unused",
      level: "info",
      group: "indexes",
      title: `${unused.length} ${unused.length === 1 ? "index" : "indexes"} never scanned since stats reset`,
      object:
        unused
          .slice(0, 3)
          .map((i) => i.name)
          .join(", ") + (unused.length > 3 ? ` +${unused.length - 3}` : ""),
      why: `idx_scan = 0 ${ageDays === null ? "since the last reset" : ageDays < 1 ? `over the last ${Math.max(1, Math.round(ageDays * 24))} h` : `over ${Math.round(ageDays)} days`}, ${fmtBytes(total)} in total. pganalyze waits 35 days before calling an index unused${ageDays !== null && ageDays < 35 ? "; a younger window proves nothing yet" : ""}. Unique and primary-key indexes are excluded: they enforce constraints.`,
      evidence: unused
        .slice(0, 6)
        .map((i) => ({ label: i.name, value: `${fmtBytes(i.bytes)} on ${i.table}` })),
      sql: unused
        .slice(0, 3)
        .map((i) => `DROP INDEX CONCURRENTLY ${i.name};`)
        .join("\n"),
      metric: { value: fmtBytes(total), label: "never read" },
      queryId: null,
    });
  }
  return out;
}

/** Every index rule, in severity order. */
export function indexFindings(
  indexes: IndexStat[],
  statsResetMs: number | null,
  nowMs: number,
): Finding[] {
  return [
    ...invalidIndexes(indexes),
    ...fragmentedIndexes(indexes),
    ...duplicateFindings(indexes),
    ...unusedIndexes(indexes, statsResetMs, nowMs),
  ];
}
