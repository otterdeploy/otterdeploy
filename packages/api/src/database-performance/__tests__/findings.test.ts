import { describe, expect, test } from "vite-plus/test";

import { deriveStatements } from "../derive";
import { duplicateIndexes, findings, healthSummary } from "../findings";
import { NOW_MS, db, indexes, probe, statements } from "./fixture";

const rows = deriveStatements(statements, db);
const list = findings(probe, rows, NOW_MS);
const byId = (id: string) => list.find((f) => f.id === id);

describe("duplicateIndexes", () => {
  test("second valid index with the same key columns on the same table", () => {
    const dup = duplicateIndexes(indexes);
    expect(dup.get("resource_metric_resource_ts_dup_idx")).toBe("resource_metric_resource_ts_idx");
    expect(dup.get("member_organizationId_idx")).toBe("member_org_dup_idx");
    expect(dup.has("resource_metric_resource_ts_idx")).toBe(false);
  });
});

describe("findings", () => {
  test("ordered critical → healthy", () => {
    const rank = { critical: 0, warning: 1, info: 2, healthy: 3 };
    for (let i = 1; i < list.length; i++) {
      const cur = list[i];
      const prev = list[i - 1];
      if (!cur || !prev) throw new Error("index");
      expect(rank[cur.level]).toBeGreaterThanOrEqual(rank[prev.level]);
    }
  });

  test("invalid index is critical with both remediations", () => {
    const f = byId("invalid:audit_log_action_uniq_idx");
    expect(f?.level).toBe("critical");
    expect(f?.sql).toContain("DROP INDEX CONCURRENTLY audit_log_action_uniq_idx");
    expect(f?.sql).toContain("REINDEX INDEX CONCURRENTLY audit_log_action_uniq_idx");
  });

  test("lock wait names the blocker and its open transaction", () => {
    const f = byId("lock:340");
    expect(f?.level).toBe("critical");
    expect(f?.why).toContain("held by pid 312");
    expect(f?.why).toContain("in transaction 4.0 s");
    expect(f?.sql).toContain("pg_cancel_backend(312)");
  });

  test("autovacuum off on a table past its trigger is critical; notification is a plain warning", () => {
    const rm = byId("vacuum:resource_metric");
    expect(rm?.level).toBe("critical");
    expect(rm?.why).toContain("pgstattuple says 12.6% exact");
    expect(rm?.sql).toContain("RESET (autovacuum_enabled)");
    expect(rm?.metric.value).toBe("13%");
    const n = byId("vacuum:notification");
    expect(n?.level).toBe("warning");
    expect(n?.sql).toBe("VACUUM (ANALYZE) notification;");
  });

  test("fragmented index becomes a reindex candidate; the 89%-dense duplicate does not", () => {
    expect(byId("fragmented:resource_metric_resource_ts_idx")?.level).toBe("warning");
    expect(byId("fragmented:resource_metric_resource_ts_dup_idx")).toBeUndefined();
    expect(byId("duplicate:resource_metric_resource_ts_dup_idx")?.level).toBe("warning");
  });

  test("tiny duplicates fold into one info line, unused excludes pk/unique and duplicates", () => {
    const tiny = byId("duplicate:small");
    expect(tiny?.level).toBe("info");
    expect(tiny?.object).toBe("member_organizationId_idx");
    const unused = byId("unused");
    expect(unused?.object).toBe("audit_log_actor_idx");
    expect(unused?.why).toContain("proves nothing yet");
  });

  test("sequential scans point at the ILIKE statement; the aggregate table names its heaviest reader", () => {
    const audit = byId("seqscan:audit_log");
    expect(audit?.queryId).toBe("3");
    expect(audit?.sql).toContain("pg_trgm");
    const metric = byId("seqscan:resource_metric");
    expect(metric?.queryId).toBe("2");
    expect(metric?.sql).toBeNull();
    // 60 rows read by seq scan is fine, not a finding.
    expect(byId("seqscan:proxy_route")).toBeUndefined();
  });

  test("slow statement rule needs both 20 ms and 100 calls, and reads the outlier as a wait", () => {
    const slow = byId("slow:1");
    expect(slow?.why).toContain("waited on a lock");
    expect(byId("slow:2")).toBeUndefined();
  });

  test("temp spill and guard rails are info; cache and connections are healthy", () => {
    expect(byId("temp:4")?.level).toBe("info");
    expect(byId("guardrails")?.evidence).toHaveLength(3);
    expect(byId("cache")?.level).toBe("healthy");
    expect(byId("connections")?.level).toBe("healthy");
  });
});

describe("healthSummary", () => {
  test("counts and what the fixes recover", () => {
    const s = healthSummary(list, probe);
    expect(s.critical).toBe(3);
    expect(s.exact).toBe(true);
    // duplicate (14.1 MB) + unused actor idx (432 KB) + the 16 KB member duplicate
    expect(s.reclaimableBytes).toBe(14_794_752 + 442_368 + 16_384);
    // fragmented index at 52% density recovers the share to 90%
    expect(s.reindexBytes).toBe(Math.round(25_460_736 * (1 - 52.19 / 90)));
    expect(s.deadBytes).toBeGreaterThan(0);
  });
});
