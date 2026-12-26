/**
 * Statements: one line per normalized statement, share of time first, with a
 * text filter, three chips, and an opt-in column set behind "Columns". A row
 * expands in place into its detail (the resource panel is already a side
 * panel; a drawer inside it would leave no room for the SQL).
 */
import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@otterdeploy/api/routers/index";

import { useState } from "react";

import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/shared/components/ui/table";
import { cn } from "@/shared/lib/utils";

import { BASE_COLUMNS, OPTIONAL_COLUMNS, StatementRow, type ColumnKey } from "./statement-row";

export type Statement =
  InferRouterOutputs<AppRouter>["database"]["performance"]["statements"]["statements"][number];

type Filter = "all" | "reads" | "writes" | "flagged";
const FILTERS: [Filter, string, (s: Statement) => boolean][] = [
  ["all", "All", () => true],
  ["reads", "Reads", (s) => s.kind === "read"],
  ["writes", "Writes", (s) => s.kind === "write"],
  ["flagged", "Flagged", (s) => s.flags.length > 0],
];

export function StatementsView({
  statements,
  focusId,
  onOpenInEditor,
}: {
  statements: Statement[];
  /** A statement to open on arrival (from the Overview list or a finding). */
  focusId: string | null;
  onOpenInEditor: (statement: Statement) => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [text, setText] = useState("");
  const [sort, setSort] = useState<ColumnKey>("pctTime");
  const [picker, setPicker] = useState(false);
  const [extra, setExtra] = useState<Set<ColumnKey>>(() => new Set());
  const [openId, setOpenId] = useState<string | null>(focusId);
  const [lastFocus, setLastFocus] = useState(focusId);
  if (focusId !== lastFocus) {
    // Render-phase reconcile: a new focus from outside opens that row.
    setLastFocus(focusId);
    setOpenId(focusId);
  }

  const pred = FILTERS.find((f) => f[0] === filter)?.[2] ?? (() => true);
  const needle = text.trim().toLowerCase();
  const columns = [...BASE_COLUMNS, ...OPTIONAL_COLUMNS.filter((c) => extra.has(c.key))];
  const rows = statements
    .filter(pred)
    .filter(
      (s) =>
        needle === "" ||
        s.query.toLowerCase().includes(needle) ||
        s.tables.some((t) => t.includes(needle)),
    )
    .sort((a, b) => Number(b[sort]) - Number(a[sort]));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Filter by text or table…"
          className="h-7 w-56 text-xs"
        />
        {FILTERS.map(([key, label]) => (
          <Button
            key={key}
            size="xs"
            variant={filter === key ? "secondary" : "ghost"}
            className="rounded-full"
            onClick={() => setFilter(key)}
          >
            {label}
          </Button>
        ))}
        <span className="flex-1" />
        <Button
          size="xs"
          variant="ghost"
          onClick={() => setPicker((v) => !v)}
          aria-expanded={picker}
        >
          Columns{extra.size > 0 ? ` · ${extra.size}` : ""} ▾
        </Button>
      </div>
      {picker ? (
        <div className="flex flex-wrap gap-1.5">
          {OPTIONAL_COLUMNS.map((c) => (
            <Button
              key={c.key}
              size="xs"
              variant={extra.has(c.key) ? "secondary" : "outline"}
              className="rounded-full"
              onClick={() =>
                setExtra((prev) => {
                  const next = new Set(prev);
                  if (next.has(c.key)) next.delete(c.key);
                  else next.add(c.key);
                  return next;
                })
              }
            >
              {c.label}
            </Button>
          ))}
        </div>
      ) : null}

      <div className="overflow-hidden rounded-lg bg-card ring-1 ring-foreground/10">
        <Table className="table-fixed [&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:first-child]:pl-4 [&_th:last-child]:pr-4">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Statement</TableHead>
              {columns.map((c) => (
                <TableHead
                  key={c.key}
                  className={cn(
                    "cursor-pointer text-right whitespace-nowrap select-none",
                    c.className,
                    sort === c.key && "text-foreground",
                  )}
                  onClick={() => setSort(c.key)}
                >
                  {c.label}
                  {sort === c.key ? " ↓" : ""}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((s) => (
              <StatementRow
                key={s.queryId}
                statement={s}
                columns={columns}
                open={openId === s.queryId}
                onToggle={() => setOpenId(openId === s.queryId ? null : s.queryId)}
                onOpenInEditor={() => onOpenInEditor(s)}
              />
            ))}
            {rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell
                  colSpan={columns.length + 1}
                  className="py-8 text-center text-xs text-muted-foreground"
                >
                  No statements match.
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
