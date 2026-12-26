/**
 * Small presentational pieces the Queries views share: a share bar, the
 * percentage-with-bar meter, SQL text, a flag chip, key/value rows, and the
 * segmented view switch. Data ink follows DESIGN.md: one grey for a single
 * series, a categorical hue only where the colour is the category.
 */
import type { ReactNode } from "react";

import { Button } from "@/shared/components/ui/button";
import { cn } from "@/shared/lib/utils";

import { formatPct } from "./format";

/** DESIGN.md categorical scale: hue by rank after sorting by magnitude. */
function seriesColor(rank: number, count: number): string {
  const hue = (210 + (rank * 360) / Math.max(1, count)) % 360;
  return `hsl(${hue} var(--chart-series-s) var(--chart-series-l))`;
}

export function ShareBar({
  items,
  format,
}: {
  items: { label: string; value: number }[];
  format: (value: number) => string;
}) {
  const total = items.reduce((a, x) => a + x.value, 0) || 1;
  return (
    <div>
      <div className="flex h-2 overflow-hidden rounded-[3px] bg-muted">
        {items.map((x, i) => (
          <span
            key={x.label}
            title={`${x.label}: ${format(x.value)} (${formatPct((100 * x.value) / total)})`}
            style={{
              width: `${(100 * x.value) / total}%`,
              background: seriesColor(i, items.length),
            }}
            className="block h-full min-w-px"
          />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-muted-foreground">
        {items.map((x, i) => (
          <span key={x.label} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="size-2 rounded-[2px]"
              style={{ background: seriesColor(i, items.length) }}
            />
            {x.label}
            <span className="font-mono font-medium text-foreground tabular-nums">
              {formatPct((100 * x.value) / total, x.value / total < 0.01 ? 1 : 0)}
            </span>
            <span className="font-mono tabular-nums">{format(x.value)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

/** A percentage AND its bar, side by side, warning-tinted past `warnAt`. */
export function TimeMeter({ pct, warnAt = 25 }: { pct: number; warnAt?: number }) {
  const warn = pct >= warnAt;
  return (
    <span className="inline-flex items-center justify-end gap-2">
      <span className={cn("font-mono tabular-nums", warn && "text-warning")}>
        {formatPct(pct, pct < 1 ? 2 : 1)}
      </span>
      <span className="h-1 w-16 shrink-0 overflow-hidden rounded-[2px] bg-muted">
        <span
          className={cn("block h-full", warn ? "bg-warning" : "bg-chart-2")}
          style={{ width: `${Math.max(1, Math.min(100, pct))}%` }}
        />
      </span>
    </span>
  );
}

export function SqlText({ sql, className }: { sql: string; className?: string }) {
  return (
    <code
      className={cn("block truncate font-mono text-[12px] text-foreground/90", className)}
      title={sql}
    >
      {sql}
    </code>
  );
}

export function FlagChip({
  level,
  children,
  title,
}: {
  level: "warning" | "info" | "critical";
  children: ReactNode;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex h-4 items-center rounded px-1.5 font-mono text-[10px] whitespace-nowrap",
        level === "critical" && "bg-destructive/10 text-destructive",
        level === "warning" && "bg-warning/10 text-warning",
        level === "info" && "bg-info/10 text-info",
      )}
    >
      {children}
    </span>
  );
}

export function Kv({
  label,
  value,
  tone,
}: {
  label: string;
  value: ReactNode;
  tone?: "warn" | "crit";
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-dashed border-border py-1 text-[12px] last:border-b-0">
      <span className="text-muted-foreground">{label}</span>
      <span
        className={cn(
          "font-mono font-medium tabular-nums",
          tone === "warn" && "text-warning",
          tone === "crit" && "text-destructive",
        )}
      >
        {value}
      </span>
    </div>
  );
}

export function Card({
  title,
  aside,
  children,
  className,
}: {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn("overflow-hidden rounded-lg bg-card ring-1 ring-foreground/10", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <h3 className="text-sm font-medium">{title}</h3>
        {aside ? <div className="text-[11.5px] text-muted-foreground">{aside}</div> : null}
      </div>
      {children}
    </section>
  );
}

export type QueriesView = "overview" | "statements" | "activity" | "health";

export function ViewSwitch({
  value,
  onChange,
  marks,
  disabled,
}: {
  value: QueriesView;
  onChange: (next: QueriesView) => void;
  /** Views carrying a red dot: something needs a look there now. */
  marks: Partial<Record<QueriesView, boolean>>;
  disabled: Partial<Record<QueriesView, boolean>>;
}) {
  const views: [QueriesView, string][] = [
    ["overview", "Overview"],
    ["statements", "Statements"],
    ["activity", "Activity"],
    ["health", "Health"],
  ];
  return (
    <div className="inline-flex overflow-hidden rounded-md border border-input" role="tablist">
      {views.map(([key, label]) => (
        <Button
          key={key}
          role="tab"
          aria-selected={value === key}
          variant="ghost"
          size="sm"
          disabled={disabled[key]}
          onClick={() => onChange(key)}
          className={cn(
            "rounded-none border-r border-input px-3.5 last:border-r-0",
            value === key ? "bg-muted text-foreground" : "text-muted-foreground",
          )}
        >
          {label}
          {marks[key] ? (
            <span
              aria-label="needs attention"
              className="ml-1 size-1.5 rounded-full bg-destructive"
            />
          ) : null}
        </Button>
      ))}
    </div>
  );
}
