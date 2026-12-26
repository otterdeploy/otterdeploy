/**
 * What a statement row expands into: timing with its dispersion, buffers and
 * WAL, the tables it names, and the two ways out (copy it; take it to the
 * Data tab's SQL editor). pg_stat_statements keeps mean / min / max / stddev
 * and no histogram, so this shows exactly those and says so rather than
 * printing a percentile it cannot back.
 */
import { Button } from "@/shared/components/ui/button";
import { copyToClipboard } from "@/shared/lib/clipboard";

import type { Statement } from "./statements-view";

import { FlagChip, Kv } from "./bits";
import { formatBytes, formatCount, formatMs, formatPct } from "./format";

export function StatementDetail({
  statement: s,
  onOpenInEditor,
}: {
  statement: Statement;
  onOpenInEditor: () => void;
}) {
  const erratic = s.flags.some((f) => f.code === "erratic");
  const blocksPerCall = (s.sharedHit + s.sharedRead) / Math.max(1, s.calls);
  return (
    <div className="flex flex-col gap-4 bg-muted/30 px-4 py-3">
      <code className="block font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap text-foreground/90">
        {s.query}
      </code>
      {s.flags.length > 0 ? (
        <div className="flex flex-col gap-1">
          {s.flags.map((f) => (
            <div key={f.code} className="flex items-start gap-2 text-[12px] text-muted-foreground">
              <FlagChip level={f.level}>{f.code.replace("_", " ")}</FlagChip>
              <span>{f.detail}</span>
            </div>
          ))}
        </div>
      ) : null}
      <div className="grid gap-x-6 gap-y-3 md:grid-cols-3">
        <div>
          <h4 className="mb-1.5 text-[10.5px] font-medium tracking-[0.05em] text-muted-foreground uppercase">
            Timing
          </h4>
          <Kv label="calls" value={formatCount(s.calls)} />
          <Kv label="mean" value={formatMs(s.meanMs)} />
          <Kv label="min" value={formatMs(s.minMs)} />
          <Kv label="max" value={formatMs(s.maxMs)} tone={erratic ? "warn" : undefined} />
          <Kv label="stddev" value={formatMs(s.stddevMs)} tone={erratic ? "warn" : undefined} />
          <Kv label="total" value={formatMs(s.totalMs)} />
          <Kv label="planning per call" value={formatMs(s.planMs / Math.max(1, s.calls))} />
        </div>
        <div>
          <h4 className="mb-1.5 text-[10.5px] font-medium tracking-[0.05em] text-muted-foreground uppercase">
            Buffers &amp; WAL
          </h4>
          <Kv
            label="shared hit / read"
            value={`${formatCount(s.sharedHit)} / ${formatCount(s.sharedRead)}`}
          />
          <Kv
            label="cache hit"
            value={formatPct(s.hitRatio)}
            tone={s.hitRatio < 95 ? "warn" : undefined}
          />
          <Kv
            label="dirtied / written"
            value={`${formatCount(s.sharedDirtied)} / ${formatCount(s.sharedWritten)}`}
          />
          <Kv
            label="temp read / written"
            value={`${formatCount(s.tempRead)} / ${formatCount(s.tempWritten)}`}
            tone={s.tempWritten > 0 ? "warn" : undefined}
          />
          <Kv label="I/O time" value={formatMs(s.ioMs)} />
          <Kv label="WAL" value={formatBytes(s.walBytes)} />
          <Kv label="blocks per call" value={formatCount(blocksPerCall)} />
        </div>
        <div>
          <h4 className="mb-1.5 text-[10.5px] font-medium tracking-[0.05em] text-muted-foreground uppercase">
            Shape
          </h4>
          <Kv label="rows per call" value={formatCount(s.rowsPerCall)} />
          <Kv label="share of calls" value={formatPct(s.pctCalls, 2)} />
          <Kv label="share of time" value={formatPct(s.pctTime, 2)} />
          <Kv label="leverage" value={`${(s.pctTime / Math.max(0.01, s.pctCalls)).toFixed(1)}×`} />
          <Kv label="tables" value={s.tables.length > 0 ? s.tables.join(", ") : "–"} />
          <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
            pg_stat_statements keeps mean, min, max and stddev, not a histogram: there is no p95 or
            p99 to show. A max far above the mean with a large stddev is the tell for a few very
            slow calls.
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={onOpenInEditor}>
          Open in SQL editor
        </Button>
        <Button size="sm" variant="ghost" onClick={() => copyToClipboard(s.query)}>
          Copy statement
        </Button>
      </div>
    </div>
  );
}
