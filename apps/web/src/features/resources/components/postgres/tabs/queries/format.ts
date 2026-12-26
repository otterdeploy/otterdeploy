/**
 * Display formatters for the Queries tab. Durations are milliseconds from
 * pg_stat_statements; the scale runs from microseconds (a primary-key lookup)
 * to minutes (a lock wait), so the unit moves with the value. Byte sizes come
 * from the shared formatter; clocks go through `@/shared/lib/clock`.
 */
import { ABSENT, formatBytes } from "@otterdeploy/shared/format";

import { CLOCK_MINUTES, clockFormatter } from "@/shared/lib/clock";

export { formatBytes };

export const formatClock = clockFormatter(CLOCK_MINUTES);

export function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return ABSENT;
  if (ms < 1) return `${Math.round(ms * 1000)} µs`;
  if (ms < 10) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${ms.toFixed(1)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

export function formatSecs(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return ABSENT;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s - m * 60)}s`;
}

export function formatCount(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return ABSENT;
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (Math.abs(n) >= 1e4) return `${(n / 1e3).toFixed(0)}k`;
  if (Math.abs(n) >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export function formatPct(p: number | null | undefined, digits = 1): string {
  if (p == null || !Number.isFinite(p)) return ABSENT;
  return `${p.toFixed(digits)}%`;
}

/** "3 min ago" from two epoch-millisecond clocks. */
export function agoMs(thenMs: number | null, nowMs: number): string {
  if (thenMs === null) return "never";
  const s = Math.max(0, (nowMs - thenMs) / 1000);
  if (s < 90) return `${Math.round(s)} s ago`;
  const m = s / 60;
  if (m < 90) return `${Math.round(m)} min ago`;
  const h = m / 60;
  if (h < 36) return `${Math.round(h)} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** One line of SQL, whitespace collapsed, for a table cell. */
export function shortSql(query: string, max = 140): string {
  const s = query.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
