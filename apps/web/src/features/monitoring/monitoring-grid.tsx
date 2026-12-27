/**
 * The Monitoring lists on the shared DataGrid: TanStack column definitions, a
 * hairline frame, nothing inline-editable. A row's "…" menu and a Switch are
 * just cells: a column whose `cell` renders them, the same way the Postgres
 * data grid puts a checkbox in its select column.
 *
 * Every column is a function-header column (the grid's own "custom chrome"
 * path), so the cell is rendered as given instead of as an editable text cell.
 */
import type { ColumnDef, RowData } from "@tanstack/react-table";

import type { DataGridFeatures } from "@/shared/components/data-grid/features";

import { DataGrid } from "@/shared/components/data-grid/data-grid";
import { useDataGrid } from "@/shared/components/data-grid/hooks/use-data-grid";
import { cn } from "@/shared/lib/utils";

import { ListFrame } from "./tab-shell";

export type ListColumn<TRow extends RowData> = ColumnDef<DataGridFeatures, TRow>;

/** The grid scrolls inside this; a Monitoring list is never long enough to reach it. */
const LIST_MAX_HEIGHT = 720;

export function listColumn<TRow extends RowData>({
  id,
  label,
  size,
  hideLabel = false,
  align = "start",
  cell,
}: {
  id: string;
  /** The header text. With `hideLabel` it is read by screen readers only. */
  label: string;
  size: number;
  hideLabel?: boolean;
  align?: "start" | "end";
  cell: (row: TRow) => React.ReactNode;
}): ListColumn<TRow> {
  return {
    id,
    size,
    enableSorting: false,
    enableResizing: false,
    header: () => (
      <span
        className={cn(
          "flex h-full items-center text-xs font-medium text-muted-foreground",
          hideLabel && "sr-only",
        )}
      >
        {label}
      </span>
    ),
    cell: ({ row }) => (
      <div
        className={cn(
          "flex size-full min-w-0 items-center gap-1.5",
          align === "end" && "justify-end",
        )}
      >
        {cell(row.original)}
      </div>
    ),
  };
}

export function MonitoringGrid<TRow extends RowData & { id: string }>({
  data,
  columns,
  rowDetail,
}: {
  data: TRow[];
  columns: ListColumn<TRow>[];
  /** Content shown under a row (an expanded incident's timeline); null for none. */
  rowDetail?: (row: TRow) => React.ReactNode;
}) {
  const grid = useDataGrid<TRow>({
    data,
    columns,
    getRowId: (row) => row.id,
    readOnly: true,
  });
  return (
    <ListFrame>
      <DataGrid
        {...grid}
        height={LIST_MAX_HEIGHT}
        rowHeight="short"
        stretchColumns
        rowDetail={rowDetail}
      />
    </ListFrame>
  );
}
