import { describe, expect, test } from "vite-plus/test";

import {
  autovacuumTrigger,
  deriveOverview,
  deriveStatements,
  statementKind,
  summarizeSessions,
  tablesIn,
} from "../derive";
import { db, sessions, statements, tables } from "./fixture";

describe("statement text", () => {
  test("kind by first keyword", () => {
    expect(statementKind("SELECT 1")).toBe("read");
    expect(statementKind("  with x as (select 1) select * from x")).toBe("read");
    expect(statementKind("UPDATE t SET a = 1")).toBe("write");
    expect(statementKind("VACUUM t")).toBe("other");
  });

  test("tables named in FROM / JOIN / UPDATE / INTO, de-duplicated", () => {
    expect(
      tablesIn(
        "SELECT r.id FROM resource r JOIN project p ON p.id = r.project_id JOIN resource x ON 1=1",
      ),
    ).toEqual(["resource", "project"]);
    expect(tablesIn('INSERT INTO "audit_log" (a) VALUES ($1)')).toEqual(["audit_log"]);
    expect(tablesIn("DELETE FROM resource_metric WHERE seq % $1 = $2")).toEqual([
      "resource_metric",
    ]);
  });
});

describe("deriveStatements", () => {
  const rows = deriveStatements(statements, db);

  test("sorted by total time with shares that sum to ~100", () => {
    expect(rows[0]?.queryId).toBe("1");
    const share = rows.reduce((a, s) => a + s.pctTime, 0);
    expect(share).toBeGreaterThan(99.5);
    expect(share).toBeLessThan(100.5);
    expect(rows[0]?.pctTime).toBeCloseTo(90.4, 0);
  });

  test("flags: erratic on a lock-wait outlier, seq_scan on ILIKE, temp on spills, wal on heavy writers", () => {
    const codes = (id: string) => rows.find((s) => s.queryId === id)?.flags.map((f) => f.code);
    expect(codes("1")).toEqual(["erratic"]);
    expect(codes("3")).toEqual(["seq_scan"]);
    expect(codes("4")).toEqual(["temp"]);
    expect(codes("6")).toEqual(["wal"]);
    expect(codes("5")).toEqual([]);
  });

  test("hit ratio and rows per call", () => {
    const agg = rows.find((s) => s.queryId === "2");
    expect(agg?.hitRatio).toBeCloseTo(99.7, 1);
    expect(agg?.rowsPerCall).toBeCloseTo(1441, 0);
  });
});

describe("deriveOverview", () => {
  const rows = deriveStatements(statements, db);
  const overview = deriveOverview({
    statements: rows,
    db,
    sessions,
    indexBlksHit: 1000,
    indexBlksRead: 10,
    statsResetMs: 1,
  });

  test("totals, cache, read efficiency, rollback rate", () => {
    expect(overview.totals.calls).toBe(1611);
    expect(overview.cacheHit).toBeCloseTo(99.98, 2);
    expect(overview.indexHit).toBeCloseTo(99.01, 1);
    expect(overview.readEfficiency).toBeCloseTo(57.7, 1);
    expect(overview.rollbackRate).toBeCloseTo(0.05, 2);
  });

  test("time by statement type, heaviest first, and the top-3 share", () => {
    expect(overview.byType[0]).toMatchObject({ label: "UPDATE" });
    expect(overview.byType.map((t) => t.label)).toEqual(["UPDATE", "SELECT", "INSERT"]);
    expect(overview.top3Share).toBeGreaterThan(97);
    expect(overview.top).toHaveLength(5);
  });

  test("session summary counts states and the blocked one", () => {
    expect(summarizeSessions(sessions)).toEqual({
      active: 2,
      idle: 1,
      idleInTransaction: 1,
      blocked: 1,
      oldestTransactionSecs: 4,
    });
  });
});

describe("autovacuumTrigger", () => {
  test("scale factor × live + threshold from settings", () => {
    const t = tables.find((x) => x.name === "resource_metric");
    if (!t) throw new Error("fixture");
    expect(autovacuumTrigger(t, db.settings)).toBeCloseTo(50_746.2, 1);
    expect(autovacuumTrigger(t, {})).toBeCloseTo(50_746.2, 1);
  });
});
