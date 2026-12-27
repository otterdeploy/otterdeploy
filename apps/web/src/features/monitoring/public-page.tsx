/**
 * The public status page as a reader sees it, from the allowlisted projection
 * (`publicStatusPageSchema`). A component with a check behind it shows its state
 * and 90 days of uptime; one without says nothing about itself.
 */
import {
  type CheckState,
  INCIDENT_STATUS_LABEL,
  type IncidentStatus,
  type Uptime,
} from "@otterdeploy/shared/monitoring";
import { type PublicStatusPage } from "@otterdeploy/shared/monitoring-public";

import { Badge } from "@/shared/components/ui/badge";
import { cn } from "@/shared/lib/utils";

import { StateLabel } from "./check-state";
import { formatExact, formatStamp } from "./format";
import { formatUptime, UptimeStrip } from "./uptime-strip";

const STATUS_TONE: Record<IncidentStatus, string> = {
  investigating: "bg-destructive/10 text-destructive",
  identified: "bg-warning/10 text-warning",
  monitoring: "bg-info/10 text-info",
  resolved: "bg-success/10 text-success",
};

/** What a visitor calls it. "Unknown" is ours to say plainly, not to hide. */
const PUBLIC_STATE_LABEL: Record<CheckState, string> = {
  up: "Operational",
  degraded: "Degraded",
  down: "Down",
  unknown: "Not measured",
};

function ComponentUptime({ uptime }: { uptime: Uptime }) {
  return (
    <div className="flex flex-col gap-1">
      <UptimeStrip uptime={uptime} className="h-6" />
      <div className="flex justify-between text-xs text-muted-foreground tabular-nums">
        <span>{uptime.days.length} days ago</span>
        <span>
          {uptime.percent === null ? "No data yet" : `${formatUptime(uptime.percent)} uptime`}
        </span>
        <span>Today</span>
      </div>
    </div>
  );
}

export function PublicPage({ page }: { page: PublicStatusPage }) {
  const names = new Map(page.components.map((c) => [c.id, c.name]));
  const open = page.incidents.filter((i) => i.status !== "resolved");
  const resolved = page.incidents.filter((i) => i.status === "resolved");
  return (
    <article className="flex flex-col gap-10">
      <header className="flex flex-col gap-3">
        <span className="h-1 w-10 rounded-full" style={{ backgroundColor: page.accent }} />
        <h1 className="text-2xl font-semibold tracking-tight">{page.name}</h1>
        {page.description ? (
          <p className="max-w-prose text-sm text-muted-foreground">{page.description}</p>
        ) : null}
      </header>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium">Components</h2>
        {page.components.length === 0 ? (
          <p className="text-sm text-muted-foreground">No components listed.</p>
        ) : (
          <ul className="divide-y divide-border/60 overflow-hidden rounded-lg ring-1 ring-foreground/10">
            {page.components.map((component) => {
              const affecting = open.filter((i) => i.componentIds.includes(component.id));
              return (
                <li key={component.id} className="flex flex-col gap-2.5 px-4 py-3 text-sm">
                  <div className="flex items-center gap-3">
                    <span className="min-w-0 flex-1 truncate">{component.name}</span>
                    {affecting.length > 0 ? (
                      <Badge
                        variant="secondary"
                        className={STATUS_TONE[affecting[0]?.status ?? "investigating"]}
                      >
                        Incident
                      </Badge>
                    ) : null}
                    {component.live ? (
                      <StateLabel
                        state={component.live.state}
                        label={PUBLIC_STATE_LABEL[component.live.state]}
                      />
                    ) : null}
                  </div>
                  {component.live ? <ComponentUptime uptime={component.live.uptime} /> : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium">Incidents</h2>
        {page.incidents.length === 0 ? (
          <p className="text-sm text-muted-foreground">No incidents in the last 14 days.</p>
        ) : (
          <ol className="flex flex-col gap-6">
            {[...open, ...resolved].map((incident) => (
              <li key={incident.id} className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant="secondary"
                    className={cn("font-medium", STATUS_TONE[incident.status])}
                  >
                    {INCIDENT_STATUS_LABEL[incident.status]}
                  </Badge>
                  <h3 className="text-sm font-medium">{incident.title}</h3>
                  <span className="text-xs text-muted-foreground">
                    {incident.componentIds.flatMap((id) => names.get(id) ?? []).join(", ")}
                  </span>
                </div>
                <ol className="flex flex-col gap-2 border-l border-border/60 pl-4">
                  {[...incident.updates].reverse().map((update) => (
                    <li key={update.id} className="flex flex-col gap-0.5">
                      <span
                        className="text-xs text-muted-foreground"
                        title={formatExact(update.at)}
                      >
                        {INCIDENT_STATUS_LABEL[update.status]} · {formatStamp(update.at)}
                      </span>
                      <p className="text-sm whitespace-pre-wrap">{update.message}</p>
                    </li>
                  ))}
                </ol>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium">Maintenance</h2>
        {page.maintenance.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing scheduled.</p>
        ) : (
          <ul className="flex flex-col gap-4">
            {page.maintenance.map((window) => (
              <li key={window.id} className="flex flex-col gap-1">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h3 className="text-sm font-medium">{window.title}</h3>
                  <span
                    className="text-xs text-muted-foreground"
                    title={formatExact(window.startsAt)}
                  >
                    {formatStamp(window.startsAt)} – {formatStamp(window.endsAt)}
                  </span>
                </div>
                {window.message ? (
                  <p className="text-sm whitespace-pre-wrap text-muted-foreground">
                    {window.message}
                  </p>
                ) : null}
                <span className="text-xs text-muted-foreground">
                  {window.componentIds.flatMap((id) => names.get(id) ?? []).join(", ")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="border-t border-border/60 pt-4 text-xs text-muted-foreground">
        Powered by otterdeploy
      </footer>
    </article>
  );
}
