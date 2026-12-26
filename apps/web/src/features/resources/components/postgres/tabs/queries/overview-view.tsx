/**
 * Overview: where the time goes (one bar by statement type, the five heaviest
 * statements with share of time beside share of calls) and four efficiency
 * numbers. One reading sentence per card, in muted type; nothing else.
 */
import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@otterdeploy/api/routers/index";

import { cn } from "@/shared/lib/utils";

import { Card, ShareBar, SqlText, TimeMeter } from "./bits";
import { formatBytes, formatCount, formatMs, formatPct, shortSql } from "./format";

export type Overview = InferRouterOutputs<AppRouter>["database"]["performance"]["overview"];

function Stat({
  label,
  value,
  sub,
  warn,
}: {
  label: string;
  value: string;
  sub: string;
  warn?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[11.5px] text-muted-foreground">{label}</span>
      <span className={cn("font-mono text-base font-medium tabular-nums", warn && "text-warning")}>
        {value}
      </span>
      <span className="truncate text-[11px] text-muted-foreground" title={sub}>
        {sub}
      </span>
    </div>
  );
}

export function OverviewView({
  data,
  onOpenStatement,
}: {
  data: Overview;
  onOpenStatement: (queryId: string) => void;
}) {
  const top = data.top;
  const first = top[0];
  const erratic = first && first.flags.some((f) => f.code === "erratic") ? first : null;
  return (
    <div className="flex flex-col gap-4">
      <Card
        title="Where the time goes"
        aside={`${formatMs(data.totals.timeMs)} across ${data.totals.statements} statements`}
      >
        <div className="flex flex-col gap-4 p-4">
          <ShareBar
            items={data.byType.map((t) => ({ label: t.label, value: t.timeMs }))}
            format={formatMs}
          />
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-4">
            <span className="pb-1.5 text-[10.5px] font-medium tracking-[0.05em] text-muted-foreground uppercase">
              Top statements
            </span>
            <span className="pb-1.5 text-right text-[10.5px] font-medium tracking-[0.05em] text-muted-foreground uppercase">
              Share of time
            </span>
            <span className="pb-1.5 text-right text-[10.5px] font-medium tracking-[0.05em] text-muted-foreground uppercase">
              Of calls
            </span>
            {top.map((s) => (
              <div key={s.queryId} className="contents">
                <button
                  type="button"
                  className="min-w-0 border-t border-border py-1.5 text-left hover:text-primary"
                  onClick={() => onOpenStatement(s.queryId)}
                >
                  <SqlText sql={shortSql(s.query, 110)} />
                </button>
                <span className="border-t border-border py-1.5 text-right">
                  <TimeMeter pct={s.pctTime} />
                </span>
                <span className="border-t border-border py-1.5 text-right font-mono text-[12px] text-muted-foreground tabular-nums">
                  {formatPct(s.pctCalls, s.pctCalls < 1 ? 1 : 0)}
                </span>
              </div>
            ))}
          </div>
          <p className="text-[12.5px] leading-relaxed text-muted-foreground">
            Top 3 statements are{" "}
            <span className="font-medium text-foreground">{formatPct(data.top3Share, 0)}</span> of
            time.
            {erratic
              ? ` The first is ${formatPct(erratic.pctCalls, 1)} of calls with a max of ${formatMs(erratic.maxMs)} against a ${formatMs(erratic.meanMs)} mean: a lock wait, not a slow plan.`
              : ""}
          </p>
        </div>
      </Card>

      <Card title="Efficiency" aside="since the last statistics reset">
        <div className="grid grid-cols-2 gap-4 p-4 md:grid-cols-4">
          <Stat
            label="Rows kept per row read"
            value={formatPct(data.readEfficiency, 0)}
            sub="tup_fetched / tup_returned"
            warn={data.readEfficiency < 30}
          />
          <Stat
            label="I/O wait share of exec time"
            value={formatPct(data.ioShare, 1)}
            sub={`index cache hit ${formatPct(data.indexHit, 2)}`}
            warn={data.ioShare > 25}
          />
          <Stat
            label="Temp files"
            value={formatBytes(data.tempBytes)}
            sub={`${formatCount(data.tempFiles)} files · work_mem ${data.workMemKb} kB`}
            warn={data.tempFiles > 0}
          />
          <Stat
            label="WAL from statements"
            value={formatBytes(data.walBytes)}
            sub={`${formatPct(data.rollbackRate, 2)} rollbacks · ${data.deadlocks} deadlocks`}
            warn={data.deadlocks > 0}
          />
        </div>
      </Card>
      <p className="text-xs text-muted-foreground">
        History (calls, latency and active sessions over time) arrives with the statistics sampler.
      </p>
    </div>
  );
}
