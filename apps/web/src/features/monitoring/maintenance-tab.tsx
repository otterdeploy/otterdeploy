/** Maintenance windows: upcoming first, then past. Schedule / edit / remove. */
import { useState } from "react";

import { useLiveQuery } from "@tanstack/react-db";

import { cn } from "@/shared/lib/utils";
import { orpc } from "@/shared/server/orpc";

import { componentNames, useComponentOptions } from "./component-picker";
import {
  invalidateMaintenance,
  type MaintenanceRow,
  maintenanceCollection,
} from "./data/monitoring";
import { formatExact, formatStamp, isPast } from "./format";
import { MaintenanceDialog } from "./maintenance-dialog";
import { listColumn, MonitoringGrid } from "./monitoring-grid";
import { report } from "./persist";
import { RowActions } from "./row-actions";
import { TabShell } from "./tab-shell";

/** The components a window touches. A cell of its own so it follows the options as they load. */
function AffectedComponents({ ids }: { ids: readonly string[] }) {
  const { options } = useComponentOptions();
  const affected = componentNames(ids, options);
  return (
    <span className="truncate text-sm">{affected.length > 0 ? affected.join(", ") : "—"}</span>
  );
}

export function MaintenanceTab() {
  const { data: windows, isLoading } = useLiveQuery((q) =>
    q.from({ m: maintenanceCollection }).orderBy(({ m }) => m.startsAt, "desc"),
  );
  const [dialog, setDialog] = useState<{ open: boolean; existing: MaintenanceRow | null }>({
    open: false,
    existing: null,
  });

  const remove = (window: MaintenanceRow) =>
    report(
      orpc.monitoring.maintenance.delete
        .call({ id: window.id, version: window.version })
        .then(() => invalidateMaintenance()),
      { success: `Removed ${window.title}`, failure: "Could not remove the window." },
    );

  /** A window that has ended reads as past, in every column. */
  const past = (window: MaintenanceRow) => isPast(window.endsAt);

  const columns = [
    listColumn<MaintenanceRow>({
      id: "title",
      label: "Title",
      size: 240,
      cell: (window) => (
        <span
          className={cn("truncate text-sm font-medium", past(window) && "text-muted-foreground")}
        >
          {window.title}
        </span>
      ),
    }),
    listColumn<MaintenanceRow>({
      id: "components",
      label: "Components",
      size: 280,
      cell: (window) => (
        <span className="flex min-w-0 text-muted-foreground">
          <AffectedComponents ids={window.componentIds} />
        </span>
      ),
    }),
    listColumn<MaintenanceRow>({
      id: "starts",
      label: "Starts",
      size: 160,
      cell: (window) => (
        <span
          className={cn("font-mono text-xs", past(window) && "text-muted-foreground")}
          title={formatExact(window.startsAt)}
        >
          {formatStamp(window.startsAt)}
        </span>
      ),
    }),
    listColumn<MaintenanceRow>({
      id: "ends",
      label: "Ends",
      size: 160,
      cell: (window) => (
        <span
          className={cn("font-mono text-xs", past(window) && "text-muted-foreground")}
          title={formatExact(window.endsAt)}
        >
          {formatStamp(window.endsAt)}
        </span>
      ),
    }),
    listColumn<MaintenanceRow>({
      id: "actions",
      label: "Actions",
      hideLabel: true,
      size: 56,
      align: "end",
      cell: (window) => (
        <RowActions
          label={window.title}
          onEdit={() => setDialog({ open: true, existing: window })}
          onRemove={() => void remove(window)}
          removeDescription="Removes the window from the control plane and from every status page it appeared on."
        />
      ),
    }),
  ];

  return (
    <TabShell
      actionLabel="Schedule maintenance"
      onAction={() => setDialog({ open: true, existing: null })}
      loading={isLoading}
      isEmpty={windows.length === 0}
      emptyTitle="No maintenance scheduled"
      dialogs={
        <MaintenanceDialog
          key={dialog.existing?.id ?? "new"}
          open={dialog.open}
          onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
          existing={dialog.existing}
        />
      }
    >
      <MonitoringGrid data={windows} columns={columns} />
    </TabShell>
  );
}
