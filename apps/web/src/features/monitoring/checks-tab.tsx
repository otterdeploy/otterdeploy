/**
 * The checks list: is it up, how fast did it answer, how has it been lately.
 * How a check is set up (interval, timeout) lives in its edit dialog.
 */
import { useState } from "react";

import { CHECK_PROTOCOL_LABEL } from "@otterdeploy/shared/monitoring";
import { useLiveQuery } from "@tanstack/react-db";

import { Switch } from "@/shared/components/ui/switch";

import { CheckDialog } from "./check-dialog";
import { CheckStateCell } from "./check-state";
import { type CheckRow, checksCollection } from "./data/monitoring";
import { listColumn, MonitoringGrid } from "./monitoring-grid";
import { report } from "./persist";
import { RowActions } from "./row-actions";
import { TabShell } from "./tab-shell";
import { formatUptime, UptimeStrip } from "./uptime-strip";

export function ChecksTab() {
  const { data: checks, isLoading } = useLiveQuery((q) =>
    q.from({ c: checksCollection }).orderBy(({ c }) => c.createdAt, "asc"),
  );
  const [dialog, setDialog] = useState<{ open: boolean; existing: CheckRow | null }>({
    open: false,
    existing: null,
  });

  const toggle = (check: CheckRow, enabled: boolean) => {
    const tx = checksCollection.update(check.id, (draft) => {
      draft.enabled = enabled;
    });
    void report(tx.isPersisted.promise, { failure: "Could not update the check." });
  };

  const remove = (check: CheckRow) => {
    const tx = checksCollection.delete(check.id);
    void report(tx.isPersisted.promise, {
      success: `Removed ${check.name}`,
      failure: "Could not remove the check.",
    });
  };

  const columns = [
    listColumn<CheckRow>({
      id: "name",
      label: "Name",
      size: 200,
      cell: (check) => <span className="truncate text-sm font-medium">{check.name}</span>,
    }),
    listColumn<CheckRow>({
      id: "state",
      label: "State",
      size: 120,
      cell: (check) => <CheckStateCell check={check} />,
    }),
    listColumn<CheckRow>({
      id: "target",
      label: "Target",
      size: 300,
      cell: (check) => (
        <>
          <span className="shrink-0 text-xs text-muted-foreground">
            {CHECK_PROTOCOL_LABEL[check.protocol]}
          </span>
          <span className="truncate font-mono text-xs" title={check.target}>
            {check.target}
          </span>
        </>
      ),
    }),
    listColumn<CheckRow>({
      id: "latency",
      label: "Response",
      size: 90,
      cell: (check) => (
        <span className="font-mono text-xs tabular-nums">
          {check.enabled && check.status?.latencyMs != null ? `${check.status.latencyMs} ms` : "—"}
        </span>
      ),
    }),
    listColumn<CheckRow>({
      id: "uptime",
      label: "Uptime, 30 days",
      size: 230,
      cell: (check) => (
        <>
          <UptimeStrip uptime={check.uptime} className="w-36 shrink-0" />
          <span className="font-mono text-xs tabular-nums">
            {formatUptime(check.uptime.percent)}
          </span>
        </>
      ),
    }),
    listColumn<CheckRow>({
      id: "enabled",
      label: "Enabled",
      size: 90,
      cell: (check) => (
        <Switch
          aria-label={`${check.name} enabled`}
          checked={check.enabled}
          onCheckedChange={(enabled) => toggle(check, enabled)}
        />
      ),
    }),
    listColumn<CheckRow>({
      id: "actions",
      label: "Actions",
      hideLabel: true,
      size: 56,
      align: "end",
      cell: (check) => (
        <RowActions
          label={check.name}
          onEdit={() => setDialog({ open: true, existing: check })}
          onRemove={() => remove(check)}
          removeDescription={`Removes the check ${check.name}. Components bound to it keep their name and lose the binding.`}
        />
      ),
    }),
  ];

  return (
    <TabShell
      actionLabel="Add check"
      onAction={() => setDialog({ open: true, existing: null })}
      loading={isLoading}
      isEmpty={checks.length === 0}
      emptyTitle="No checks"
      dialogs={
        <CheckDialog
          key={dialog.existing?.id ?? "new"}
          open={dialog.open}
          onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
          existing={dialog.existing}
        />
      }
    >
      <MonitoringGrid data={checks} columns={columns} />
    </TabShell>
  );
}
