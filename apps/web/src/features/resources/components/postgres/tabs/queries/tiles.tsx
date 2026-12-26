/**
 * The four tiles above the views. One number each; colour only where the
 * number is a state (a lock wait, a critical finding). Before the extension
 * is enabled the first two say so rather than showing zeros.
 */
import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@otterdeploy/api/routers/index";

import { StatTile } from "@/features/resources/components/_shared/overview-atoms";

import { formatCount, formatMs, formatPct } from "./format";

type Outputs = InferRouterOutputs<AppRouter>["database"]["performance"];
type Overview = Outputs["overview"] | undefined;
type Summary = Outputs["health"]["summary"] | undefined;

interface TileProps {
  label: string;
  value: string;
  sub?: string;
  valueClass?: string;
}

const NEEDS_EXTENSION = "needs pg_stat_statements";

function timeTile(ov: Overview): TileProps {
  if (!ov) return { label: "Database time", value: "–", sub: NEEDS_EXTENSION };
  return {
    label: "Database time",
    value: formatMs(ov.totals.timeMs),
    sub: `${formatCount(ov.totals.calls)} calls · ${formatMs(ov.meanMs)} mean`,
  };
}

function cacheTile(ov: Overview): TileProps {
  if (!ov) return { label: "Cache hit", value: "–", sub: NEEDS_EXTENSION };
  return {
    label: "Cache hit",
    value: formatPct(ov.cacheHit, 2),
    sub: `${formatCount(ov.diskReads)} disk reads since reset`,
  };
}

function sessionsTile(ov: Overview, activeNow: number | null): TileProps {
  if (!ov) {
    return { label: "Sessions", value: activeNow === null ? "–" : `${activeNow} active` };
  }
  const blocked = ov.sessions.blocked;
  return {
    label: "Sessions",
    value: `${ov.sessions.active} active`,
    sub: blocked > 0 ? `${blocked} waiting on a lock` : `${ov.sessions.idle} idle · no lock waits`,
    valueClass: blocked > 0 ? "text-destructive" : undefined,
  };
}

function findingsTile(summary: Summary): TileProps {
  if (!summary) return { label: "Findings", value: "–", sub: "checking…" };
  const tone =
    summary.critical > 0 ? "text-destructive" : summary.warnings > 0 ? "text-warning" : undefined;
  return {
    label: "Findings",
    value: String(summary.critical + summary.warnings),
    sub: `${summary.critical} critical · ${summary.warnings} warnings`,
    valueClass: tone,
  };
}

export function Tiles({
  overview,
  activeNow,
  summary,
}: {
  overview: Overview;
  /** Active sessions from the Activity read, for before the extension exists. */
  activeNow: number | null;
  summary: Summary;
}) {
  const tiles = [
    timeTile(overview),
    cacheTile(overview),
    sessionsTile(overview, activeNow),
    findingsTile(summary),
  ];
  return (
    <div className="grid grid-cols-2 gap-2.5 xl:grid-cols-4">
      {tiles.map((t) => (
        <StatTile key={t.label} mono {...t} />
      ))}
    </div>
  );
}
