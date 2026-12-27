"use client";

import type {
  ColumnPinningState,
  ColumnVisibilityState,
  Row,
  RowData,
} from "@tanstack/react-table";
import type { VirtualItem } from "@tanstack/react-virtual";

import * as React from "react";

import type { DataGridFeatures } from "@/shared/components/data-grid/features";
import type {
  CellPosition,
  Direction,
  RowHeightValue,
  DataGridTableMeta,
} from "@/shared/components/data-grid/types";

import { DataGridCell } from "@/shared/components/data-grid/data-grid-cell";
import { useComposedRefs } from "@/shared/components/data-grid/lib/compose-refs";
import {
  flexRender,
  getCellKey,
  getColumnBorderVisibility,
  getColumnPinningStyle,
  getRowHeightValue,
} from "@/shared/components/data-grid/lib/data-grid";
import { cn } from "@/shared/lib/utils";

interface DataGridRowProps<TData extends RowData> extends React.ComponentProps<"div"> {
  row: Row<DataGridFeatures, TData>;
  tableMeta: DataGridTableMeta;
  virtualItem: VirtualItem;
  measureElement: (node: Element | null) => void;
  rowMapRef: React.RefObject<Map<number, HTMLDivElement>>;
  rowHeight: RowHeightValue;
  columnVisibility: ColumnVisibilityState;
  columnPinning: ColumnPinningState;
  focusedCell: CellPosition | null;
  editingCell: CellPosition | null;
  cellSelectionKeys: Set<string>;
  searchMatchColumns: Set<string> | null;
  activeSearchMatch: CellPosition | null;
  dir: Direction;
  readOnly: boolean;
  stretchColumns: boolean;
  adjustLayout: boolean;
  /** Shown under the cells, inside the row; the row's height follows it. */
  detail?: React.ReactNode;
}

function hasDetail(detail: React.ReactNode): boolean {
  return detail !== null && detail !== undefined && detail !== false;
}

const MemoizedDataGridRow = React.memo(DataGridRowImpl, (prev, next) => {
  const prevRowIndex = prev.virtualItem.index;
  const nextRowIndex = next.virtualItem.index;

  // Re-render if row identity changed
  if (prev.row.id !== next.row.id) {
    return false;
  }

  // Re-render if row data (original) reference changed
  if (prev.row.original !== next.row.original) {
    return false;
  }

  // Re-render if virtual position changed (handles transform updates)
  if (prev.virtualItem.start !== next.virtualItem.start) {
    return false;
  }

  // Re-render if focus state changed for this row
  const prevHasFocus = prev.focusedCell?.rowIndex === prevRowIndex;
  const nextHasFocus = next.focusedCell?.rowIndex === nextRowIndex;

  if (prevHasFocus !== nextHasFocus) {
    return false;
  }

  // Re-render if focused column changed within this row
  if (nextHasFocus && prevHasFocus) {
    if (prev.focusedCell?.columnId !== next.focusedCell?.columnId) {
      return false;
    }
  }

  // Re-render if editing state changed for this row
  const prevHasEditing = prev.editingCell?.rowIndex === prevRowIndex;
  const nextHasEditing = next.editingCell?.rowIndex === nextRowIndex;

  if (prevHasEditing !== nextHasEditing) {
    return false;
  }

  // Re-render if editing column changed within this row
  if (nextHasEditing && prevHasEditing) {
    if (prev.editingCell?.columnId !== next.editingCell?.columnId) {
      return false;
    }
  }

  // Re-render if this row's selected cells changed
  // Using stable Set reference that only includes this row's cells
  if (prev.cellSelectionKeys !== next.cellSelectionKeys) {
    return false;
  }

  // Re-render if column visibility changed
  if (prev.columnVisibility !== next.columnVisibility) {
    return false;
  }

  // Re-render if row height changed
  if (prev.rowHeight !== next.rowHeight) {
    return false;
  }

  // Re-render if column pinning state changed
  if (prev.columnPinning !== next.columnPinning) {
    return false;
  }

  // Re-render if readOnly changed
  if (prev.readOnly !== next.readOnly) {
    return false;
  }

  // Re-render if search match columns changed for this row
  if (prev.searchMatchColumns !== next.searchMatchColumns) {
    return false;
  }

  // Re-render if active search match changed for this row
  if (prev.activeSearchMatch?.columnId !== next.activeSearchMatch?.columnId) {
    return false;
  }

  // Re-render if direction changed
  if (prev.dir !== next.dir) {
    return false;
  }

  // Re-render if adjustLayout state changed
  if (prev.adjustLayout !== next.adjustLayout) {
    return false;
  }

  // Re-render if stretchColumns changed
  if (prev.stretchColumns !== next.stretchColumns) {
    return false;
  }

  // Re-render when the row opens or closes its detail. The node's identity
  // changes every render, so only its presence is compared.
  if (hasDetail(prev.detail) !== hasDetail(next.detail)) {
    return false;
  }

  // Skip re-render - props are equal
  return true;
});

// React.memo erases the generic, so re-expose it through an overloaded
// wrapper: callers see the generic signature, the memoized inner component
// still short-circuits re-renders. No assertion involved.
export function DataGridRow<TData extends RowData>(
  props: DataGridRowProps<TData>,
): React.JSX.Element;
export function DataGridRow(props: DataGridRowProps<RowData>): React.JSX.Element {
  return <MemoizedDataGridRow {...props} />;
}

function DataGridRowImpl<TData extends RowData>({
  row,
  tableMeta,
  virtualItem,
  measureElement,
  rowMapRef,
  rowHeight,
  // Read ONLY by the memo comparator above; the row itself draws nothing from
  // them. They are still destructured here so they cannot reach `...props` and
  // be spread onto the row `<div>` as attributes: TanStack Table v9 builds its
  // string-keyed state dictionaries with `Object.create(null)` (table-core's
  // `makeObjectMap`), and React coerces an unknown attribute's value to a
  // string — which on a null-prototype object throws rather than producing
  // "[object Object]", taking the whole workbench down with it.
  columnVisibility: _columnVisibility,
  columnPinning: _columnPinning,
  focusedCell,
  editingCell,
  cellSelectionKeys,
  searchMatchColumns,
  activeSearchMatch,
  dir,
  readOnly,
  stretchColumns,
  adjustLayout,
  detail,
  className,
  style,
  ref,
  ...props
}: DataGridRowProps<TData>) {
  const virtualRowIndex = virtualItem.index;

  const onRowChange = (node: HTMLDivElement | null) => {
    if (typeof virtualRowIndex === "undefined") return;

    if (node) {
      measureElement(node);
      rowMapRef.current?.set(virtualRowIndex, node);
    } else {
      rowMapRef.current?.delete(virtualRowIndex);
    }
  };

  const rowRef = useComposedRefs(ref, onRowChange);

  const isRowSelected = row.getIsSelected();

  const visibleCells = row.getVisibleCells();
  const rowHeightPx = `${getRowHeightValue(rowHeight)}px`;
  const showDetail = hasDetail(detail);

  return (
    <div
      key={row.id}
      role="row"
      aria-rowindex={virtualRowIndex + 2}
      aria-selected={isRowSelected}
      data-index={virtualRowIndex}
      data-slot="grid-row"
      tabIndex={-1}
      {...props}
      ref={rowRef}
      className={cn(
        // No [content-visibility:auto]: the virtualizer already culls off-screen
        // rows; the browser's lazy-paint on top of it causes per-row flicker
        // while scrolling.
        "absolute flex w-full border-b",
        showDetail && "flex-col",
        !adjustLayout && "will-change-transform",
        className,
      )}
      style={{
        // An open detail makes the row as tall as its content; the virtualizer
        // measures it, and the cells keep their own fixed-height strip.
        height: showDetail ? undefined : rowHeightPx,
        ...(adjustLayout
          ? { top: `${virtualItem.start}px` }
          : { transform: `translateY(${virtualItem.start}px)` }),
        ...style,
      }}
    >
      <div
        className={showDetail ? "flex w-full shrink-0" : "contents"}
        style={showDetail ? { height: rowHeightPx } : undefined}
      >
        {visibleCells.map((cell, colIndex) => {
          const columnId = cell.column.id;

          const isCellFocused =
            focusedCell?.rowIndex === virtualRowIndex && focusedCell?.columnId === columnId;
          const isCellEditing =
            editingCell?.rowIndex === virtualRowIndex && editingCell?.columnId === columnId;
          const isCellSelected =
            cellSelectionKeys?.has(getCellKey(virtualRowIndex, columnId)) ?? false;

          const isSearchMatch = searchMatchColumns?.has(columnId) ?? false;
          const isActiveSearchMatch = activeSearchMatch?.columnId === columnId;

          const nextCell = visibleCells[colIndex + 1];
          const isLastColumn = colIndex === visibleCells.length - 1;
          const { showEndBorder, showStartBorder } = getColumnBorderVisibility({
            column: cell.column,
            nextColumn: nextCell?.column,
            isLastColumn,
          });

          return (
            <div
              key={cell.id}
              role="gridcell"
              aria-colindex={colIndex + 1}
              data-highlighted={isCellFocused ? "" : undefined}
              data-slot="grid-cell"
              tabIndex={-1}
              className={cn({
                grow: stretchColumns && columnId !== "select",
                "border-e": showEndBorder,
                "border-s": showStartBorder && columnId !== "select",
              })}
              style={{
                ...getColumnPinningStyle({ column: cell.column, dir }),
                width: `calc(var(--col-${columnId}-size) * 1px)`,
              }}
            >
              {typeof cell.column.columnDef.header === "function" ? (
                <div
                  className={cn("size-full px-3 py-1.5", {
                    "bg-primary/10": isRowSelected,
                  })}
                >
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </div>
              ) : (
                <DataGridCell
                  cell={cell}
                  tableMeta={tableMeta}
                  rowIndex={virtualRowIndex}
                  columnId={columnId}
                  rowHeight={rowHeight}
                  isFocused={isCellFocused}
                  isEditing={isCellEditing}
                  isSelected={isCellSelected}
                  isSearchMatch={isSearchMatch}
                  isActiveSearchMatch={isActiveSearchMatch}
                  readOnly={readOnly}
                />
              )}
            </div>
          );
        })}
      </div>
      {showDetail ? detail : null}
    </div>
  );
}
