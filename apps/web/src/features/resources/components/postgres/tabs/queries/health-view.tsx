/**
 * Health: the rules' findings, collapsed to title / object / one metric until
 * opened; inside, why, the evidence, and the remediation SQL to copy. One
 * summary line above says what the fixes would recover. Nothing here runs SQL
 * against the database: the SQL is for the operator, in the Data tab.
 */
import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@otterdeploy/api/routers/index";

import { useState } from "react";

import { Button } from "@/shared/components/ui/button";
import { copyToClipboard } from "@/shared/lib/clipboard";
import { cn } from "@/shared/lib/utils";

import { formatBytes, formatClock } from "./format";

type Health = InferRouterOutputs<AppRouter>["database"]["performance"]["health"];
type Finding = Health["findings"][number];
type Group = "all" | Finding["group"];

const GROUPS: [Group, string][] = [
  ["all", "All"],
  ["indexes", "Indexes"],
  ["vacuum", "Vacuum"],
  ["queries", "Queries"],
  ["activity", "Activity"],
  ["settings", "Settings"],
];
const LEVEL_DOT: Record<Finding["level"], string> = {
  critical: "bg-destructive",
  warning: "bg-warning",
  info: "ring-1.5 ring-inset ring-muted-foreground",
  healthy: "bg-success",
};
const LEVEL_LABEL: Record<Finding["level"], string> = {
  critical: "Critical",
  warning: "Warning",
  info: "Info",
  healthy: "Healthy",
};

function Count({ n, tone }: { n: number; tone: "crit" | "warn" | "none" }) {
  return (
    <b
      className={cn(
        "font-mono font-medium",
        n > 0 && tone === "crit" && "text-destructive",
        n > 0 && tone === "warn" && "text-warning",
        (n === 0 || tone === "none") && "text-foreground",
      )}
    >
      {n}
    </b>
  );
}

export function HealthView({
  data,
  onOpenStatement,
}: {
  data: Health;
  onOpenStatement: (queryId: string) => void;
}) {
  const [group, setGroup] = useState<Group>("all");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const { summary } = data;
  const list = data.findings
    .filter((f) => f.level !== "healthy")
    .filter((f) => group === "all" || f.group === group);
  const healthy = data.findings.filter((f) => f.level === "healthy");
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-muted-foreground">
        <span>
          <Count n={summary.critical} tone="crit" /> critical
        </span>
        <span>
          <Count n={summary.warnings} tone="warn" /> warnings
        </span>
        <span>
          <Count n={summary.info} tone="none" /> info
        </span>
        <span className="flex-1" />
        <span>
          reclaimable{" "}
          <b className="font-mono font-medium text-foreground">
            {formatBytes(summary.reclaimableBytes)}
          </b>
          {" · "}reindex recovers{" "}
          <b className="font-mono font-medium text-foreground">
            ≈{formatBytes(summary.reindexBytes)}
          </b>
          {" · "}dead space{" "}
          <b className="font-mono font-medium text-foreground">≈{formatBytes(summary.deadBytes)}</b>
          {summary.exact ? "" : " (estimates: enable pgstattuple for exact)"}
        </span>
      </div>

      <div className="overflow-hidden rounded-lg bg-card ring-1 ring-foreground/10">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
          <div className="flex flex-wrap gap-1">
            {GROUPS.map(([key, label]) => (
              <Button
                key={key}
                size="xs"
                variant={group === key ? "secondary" : "ghost"}
                className="rounded-full"
                onClick={() => setGroup(key)}
              >
                {label}
              </Button>
            ))}
          </div>
          <span className="font-mono text-[11px] text-muted-foreground">
            checked {formatClock(data.checkedAtMs)}
          </span>
        </div>
        {list.map((f) => (
          <FindingRow
            key={f.id}
            finding={f}
            open={open.has(f.id)}
            onToggle={() => toggle(f.id)}
            onOpenStatement={onOpenStatement}
          />
        ))}
        {list.length === 0 ? (
          <p className="px-4 py-8 text-center text-xs text-muted-foreground">
            Nothing to report in this group.
          </p>
        ) : null}
      </div>
      {healthy.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {healthy.length} checks healthy:{" "}
          {healthy.map((f) => `${f.title.toLowerCase()} (${f.object})`).join(", ")}.
        </p>
      ) : null}
    </div>
  );
}

function FindingRow({
  finding: f,
  open,
  onToggle,
  onOpenStatement,
}: {
  finding: Finding;
  open: boolean;
  onToggle: () => void;
  onOpenStatement: (queryId: string) => void;
}) {
  return (
    <div className="border-b border-border last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="grid w-full grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-3 px-4 py-2.5 text-left hover:bg-muted/50"
      >
        <span
          aria-label={LEVEL_LABEL[f.level]}
          className={cn("mt-1.5 ml-1 size-2 rounded-full", LEVEL_DOT[f.level])}
        />
        <span className="min-w-0">
          <span className="block text-[13px] font-medium">{f.title}</span>
          <span className="block truncate font-mono text-[11.5px] text-muted-foreground">
            {f.object}
          </span>
        </span>
        <span className="text-right">
          <span className="block font-mono text-[13px] font-medium tabular-nums">
            {f.metric.value}
          </span>
          <span className="block text-[10.5px] text-muted-foreground">{f.metric.label}</span>
        </span>
      </button>
      {open ? (
        <div className="flex flex-col gap-3 px-4 pb-4 pl-[46px]">
          <p className="text-[12px] leading-relaxed text-muted-foreground">{f.why}</p>
          {f.evidence.length > 0 ? (
            <dl className="overflow-hidden rounded-md ring-1 ring-foreground/10">
              {f.evidence.map((e) => (
                <div
                  key={e.label}
                  className="flex gap-3 border-t border-border px-3 py-1.5 text-[11.5px] first:border-t-0"
                >
                  <dt className="w-36 shrink-0 text-muted-foreground">{e.label}</dt>
                  <dd className="min-w-0 font-mono break-words">{e.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {f.sql ? (
            <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap">
              {f.sql}
            </pre>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {f.sql ? (
              <Button size="xs" variant="outline" onClick={() => copyToClipboard(f.sql ?? "")}>
                Copy SQL
              </Button>
            ) : null}
            {f.queryId ? (
              <Button size="xs" variant="outline" onClick={() => onOpenStatement(f.queryId ?? "")}>
                Open statement
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
