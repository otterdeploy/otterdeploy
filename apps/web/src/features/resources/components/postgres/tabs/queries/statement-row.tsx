import { TableCell, TableRow } from "@/shared/components/ui/table";
import { cn } from "@/shared/lib/utils";

/**
 * One statement row of the Statements table, and the column set it can show.
 * A row expands in place into `StatementDetail`; the optional columns are the
 * pg_stat_statements facts most people never need at once.
 */
import type { Statement } from "./statements-view";

import { FlagChip, SqlText, TimeMeter } from "./bits";
import { formatBytes, formatCount, formatMs, formatPct, shortSql } from "./format";
import { StatementDetail } from "./statement-detail";

export type ColumnKey =
  | "pctTime"
  | "calls"
  | "meanMs"
  | "maxMs"
  | "pctCalls"
  | "stddevMs"
  | "rowsPerCall"
  | "hitRatio"
  | "ioMs"
  | "walBytes"
  | "tempWritten";
export interface Column {
  key: ColumnKey;
  label: string;
  cell: (s: Statement) => React.ReactNode;
  className?: string;
}
export const BASE_COLUMNS: Column[] = [
  {
    key: "pctTime",
    label: "% time",
    cell: (s) => <TimeMeter pct={s.pctTime} />,
    className: "w-28",
  },
  { key: "calls", label: "Calls", cell: (s) => formatCount(s.calls), className: "w-20" },
  { key: "meanMs", label: "Mean", cell: (s) => formatMs(s.meanMs), className: "w-24" },
  {
    key: "maxMs",
    label: "Max",
    cell: (s) => (
      <span
        className={
          s.flags.some((f) => f.code === "erratic") ? "text-warning" : "text-muted-foreground"
        }
      >
        {formatMs(s.maxMs)}
      </span>
    ),
    className: "w-24",
  },
];
export const OPTIONAL_COLUMNS: Column[] = [
  {
    key: "pctCalls",
    label: "% calls",
    cell: (s) => formatPct(s.pctCalls, s.pctCalls < 1 ? 2 : 1),
    className: "w-20",
  },
  { key: "stddevMs", label: "σ", cell: (s) => formatMs(s.stddevMs), className: "w-24" },
  {
    key: "rowsPerCall",
    label: "Rows/call",
    cell: (s) => formatCount(s.rowsPerCall),
    className: "w-24",
  },
  { key: "hitRatio", label: "Cache", cell: (s) => formatPct(s.hitRatio, 0), className: "w-20" },
  { key: "ioMs", label: "I/O time", cell: (s) => formatMs(s.ioMs), className: "w-24" },
  { key: "walBytes", label: "WAL", cell: (s) => formatBytes(s.walBytes), className: "w-20" },
  {
    key: "tempWritten",
    label: "Temp",
    cell: (s) => (s.tempWritten > 0 ? formatBytes(s.tempWritten * 8192) : "–"),
    className: "w-20",
  },
];

export function StatementRow({
  statement: s,
  columns,
  open,
  onToggle,
  onOpenInEditor,
}: {
  statement: Statement;
  columns: Column[];
  open: boolean;
  onToggle: () => void;
  onOpenInEditor: () => void;
}) {
  return (
    <>
      <TableRow
        onClick={onToggle}
        aria-expanded={open}
        className={cn("cursor-pointer", open && "bg-primary/5 hover:bg-primary/5")}
      >
        <TableCell className="py-2">
          <SqlText sql={shortSql(s.query)} />
          {s.flags.length > 0 ? (
            <div className="mt-1 flex gap-1.5">
              {s.flags.map((f) => (
                <FlagChip key={f.code} level={f.level} title={f.detail}>
                  {f.code.replace("_", " ")}
                </FlagChip>
              ))}
            </div>
          ) : null}
        </TableCell>
        {columns.map((c) => (
          <TableCell key={c.key} className="py-2 text-right font-mono text-[12px] tabular-nums">
            {c.cell(s)}
          </TableCell>
        ))}
      </TableRow>
      {open ? (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={columns.length + 1} className="p-0">
            <StatementDetail statement={s} onOpenInEditor={onOpenInEditor} />
          </TableCell>
        </TableRow>
      ) : null}
    </>
  );
}
