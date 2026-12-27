/**
 * Incidents: one row per incident, newest first, expandable to its update
 * timeline. Report / post update / edit / remove.
 */
import { useState } from "react";

import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { INCIDENT_STATUS_LABEL, type IncidentStatus } from "@otterdeploy/shared/monitoring";
import { useLiveQuery } from "@tanstack/react-db";
import { useQuery } from "@tanstack/react-query";

import { Badge } from "@/shared/components/ui/badge";
import { Button } from "@/shared/components/ui/button";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { cn } from "@/shared/lib/utils";
import { orpc } from "@/shared/server/orpc";

import { componentNames, useComponentOptions } from "./component-picker";
import { type IncidentRow, incidentsCollection, invalidateIncidents } from "./data/monitoring";
import { formatExact, formatStamp } from "./format";
import { IncidentDialog } from "./incident-dialog";
import { IncidentUpdateDialog } from "./incident-update-dialog";
import { listColumn, MonitoringGrid } from "./monitoring-grid";
import { report } from "./persist";
import { RowActions } from "./row-actions";
import { TabShell } from "./tab-shell";

const STATUS_TONE: Record<IncidentStatus, string> = {
  investigating: "bg-destructive/10 text-destructive",
  identified: "bg-warning/10 text-warning",
  monitoring: "bg-info/10 text-info",
  resolved: "bg-success/10 text-success",
};

function StatusBadge({ status }: { status: IncidentStatus }) {
  return (
    <Badge variant="secondary" className={cn("font-medium", STATUS_TONE[status])}>
      {INCIDENT_STATUS_LABEL[status]}
    </Badge>
  );
}

/** The components an incident touches. A cell of its own so it follows the options as they load. */
function AffectedComponents({ ids }: { ids: readonly string[] }) {
  const { options } = useComponentOptions();
  const affected = componentNames(ids, options);
  return (
    <span className="truncate text-sm text-muted-foreground">
      {affected.length > 0 ? affected.join(", ") : "No components"}
    </span>
  );
}

export function IncidentsTab() {
  const { data: incidents, isLoading } = useLiveQuery((q) =>
    q.from({ i: incidentsCollection }).orderBy(({ i }) => i.startedAt, "desc"),
  );
  const [dialog, setDialog] = useState<{ open: boolean; existing: IncidentRow | null }>({
    open: false,
    existing: null,
  });
  const [updating, setUpdating] = useState<IncidentRow | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const remove = (incident: IncidentRow) =>
    report(
      orpc.monitoring.incidents.delete
        .call({ id: incident.id, version: incident.version })
        .then(() => invalidateIncidents()),
      { success: `Removed ${incident.title}`, failure: "Could not remove the incident." },
    );

  const columns = [
    listColumn<IncidentRow>({
      id: "expand",
      label: "Timeline",
      hideLabel: true,
      size: 44,
      cell: (incident) => {
        const open = expanded === incident.id;
        return (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${incident.title}`}
            className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted"
            onClick={() => setExpanded(open ? null : incident.id)}
          >
            <HugeiconsIcon
              icon={open ? ArrowDown01Icon : ArrowRight01Icon}
              strokeWidth={2}
              className="size-3.5"
            />
          </button>
        );
      },
    }),
    listColumn<IncidentRow>({
      id: "status",
      label: "Status",
      size: 120,
      cell: (incident) => <StatusBadge status={incident.status} />,
    }),
    listColumn<IncidentRow>({
      id: "title",
      label: "Incident",
      size: 280,
      cell: (incident) => <span className="truncate text-sm font-medium">{incident.title}</span>,
    }),
    listColumn<IncidentRow>({
      id: "components",
      label: "Components",
      size: 200,
      cell: (incident) => <AffectedComponents ids={incident.componentIds} />,
    }),
    listColumn<IncidentRow>({
      id: "started",
      label: "Started",
      size: 140,
      cell: (incident) => (
        <span className="font-mono text-xs" title={formatExact(incident.startedAt)}>
          {formatStamp(incident.startedAt)}
        </span>
      ),
    }),
    listColumn<IncidentRow>({
      id: "resolved",
      label: "Resolved",
      size: 140,
      cell: (incident) =>
        incident.resolvedAt ? (
          <span className="font-mono text-xs" title={formatExact(incident.resolvedAt)}>
            {formatStamp(incident.resolvedAt)}
          </span>
        ) : (
          <span className="text-sm text-muted-foreground">—</span>
        ),
    }),
    listColumn<IncidentRow>({
      id: "actions",
      label: "Actions",
      hideLabel: true,
      size: 160,
      align: "end",
      cell: (incident) => (
        <>
          <Button variant="outline" size="sm" onClick={() => setUpdating(incident)}>
            Post update
          </Button>
          <RowActions
            label={incident.title}
            onEdit={() => setDialog({ open: true, existing: incident })}
            onRemove={() => void remove(incident)}
            removeDescription="Removes the incident and every update on its timeline from the control plane and from every status page."
          />
        </>
      ),
    }),
  ];

  return (
    <TabShell
      actionLabel="Report incident"
      onAction={() => setDialog({ open: true, existing: null })}
      loading={isLoading}
      isEmpty={incidents.length === 0}
      emptyTitle="No incidents"
      dialogs={
        <>
          <IncidentDialog
            key={dialog.existing?.id ?? "new"}
            open={dialog.open}
            onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
            existing={dialog.existing}
          />
          <IncidentUpdateDialog
            key={updating?.id ?? "none"}
            incident={updating}
            onOpenChange={(open) => {
              if (!open) setUpdating(null);
            }}
          />
        </>
      }
    >
      <MonitoringGrid
        data={incidents}
        columns={columns}
        rowDetail={(incident) =>
          expanded === incident.id ? <Timeline incidentId={incident.id} /> : null
        }
      />
    </TabShell>
  );
}

function Timeline({ incidentId }: { incidentId: IncidentRow["id"] }) {
  const detail = useQuery(
    orpc.monitoring.incidents.get.queryOptions({ input: { id: incidentId } }),
  );
  if (detail.isPending) return <Skeleton className="mx-3 mb-3 h-12" />;
  if (detail.isError) {
    return <p className="px-12 pb-3 text-xs text-destructive">Could not load the timeline.</p>;
  }
  const { updates, postmortem } = detail.data;
  return (
    <div className="flex flex-col gap-3 px-12 pt-1 pb-4">
      <ol className="flex flex-col gap-2.5">
        {[...updates].reverse().map((update) => (
          <li key={update.id} className="flex gap-3 text-sm">
            <span
              className="w-28 shrink-0 font-mono text-xs text-muted-foreground"
              title={formatExact(update.createdAt)}
            >
              {formatStamp(update.createdAt)}
            </span>
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-xs font-medium">{INCIDENT_STATUS_LABEL[update.status]}</span>
              <p className="text-sm whitespace-pre-wrap">{update.message}</p>
            </div>
          </li>
        ))}
      </ol>
      {postmortem ? (
        <div className="flex flex-col gap-1 border-t border-border/60 pt-3">
          <span className="text-xs text-muted-foreground">Postmortem (internal)</span>
          <p className="text-sm whitespace-pre-wrap">{postmortem}</p>
        </div>
      ) : null}
    </div>
  );
}
