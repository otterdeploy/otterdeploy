/**
 * One bar per UTC day, oldest first, with the exact percentage beside it. A day
 * nobody measured is an empty bar, not a green one.
 */
import { CHECK_STATE_LABEL, type CheckState, type Uptime } from "@otterdeploy/shared/monitoring";

import { cn } from "@/shared/lib/utils";

const BAR: Record<CheckState, string> = {
  up: "bg-success/70",
  degraded: "bg-warning",
  down: "bg-destructive",
  unknown: "bg-foreground/10",
};

/** "99.98%", "100%": two decimals at most, and never rounded up to 100. */
export function formatUptime(percent: number | null): string {
  return percent === null ? "—" : `${Math.floor(percent * 100) / 100}%`;
}

function dayTitle(day: Uptime["days"][number]): string {
  return day.percent === null
    ? `${day.date}: not measured`
    : `${day.date}: ${formatUptime(day.percent)}, ${CHECK_STATE_LABEL[day.state].toLowerCase()}`;
}

export function UptimeStrip({ uptime, className }: { uptime: Uptime; className?: string }) {
  const outages = uptime.days.filter((d) => d.state === "down").length;
  return (
    <span
      role="img"
      aria-label={`${uptime.days.length}-day uptime ${formatUptime(uptime.percent)}, down on ${outages} ${outages === 1 ? "day" : "days"}`}
      className={cn("flex h-5 items-stretch gap-px", className)}
    >
      {uptime.days.map((day) => (
        <span
          key={day.date}
          title={dayTitle(day)}
          className={cn("min-w-0.5 flex-1 rounded-[1px]", BAR[day.state])}
        />
      ))}
    </span>
  );
}
