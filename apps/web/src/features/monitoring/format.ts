/**
 * Time on the monitoring screens: ISO instants off the wire, Temporal in the
 * middle, the viewer's clock on the way out. No `Date` anywhere (CLAUDE.md).
 */
import { Temporal } from "@otterdeploy/shared/temporal";

import { CLOCK_EXACT, CLOCK_STAMP, clockFormatter, epochMsFromIso } from "@/shared/lib/clock";

const stamp = clockFormatter(CLOCK_STAMP);
const exact = clockFormatter(CLOCK_EXACT);

/** "Oct 12, 21:00" in the viewer's zone; a dash for a value that isn't a time. */
export function formatStamp(iso: string): string {
  const ms = epochMsFromIso(iso);
  return ms === null ? "—" : stamp(ms);
}

/** With the year, for hovers and detail rows. */
export function formatExact(iso: string): string {
  const ms = epochMsFromIso(iso);
  return ms === null ? "—" : exact(ms);
}

/** The viewer's IANA zone, as the browser reports it. */
export function viewerZone(): string {
  return Temporal.Now.timeZoneId();
}

/**
 * An ISO instant as the `YYYY-MM-DDTHH:mm` a `<input type="datetime-local">`
 * holds, in the viewer's zone. Empty for anything that isn't an instant.
 */
export function isoToLocalInput(iso: string): string {
  const ms = epochMsFromIso(iso);
  if (ms === null) return "";
  const zoned = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(viewerZone());
  return zoned.toPlainDateTime().toString({ smallestUnit: "minute" });
}

/**
 * The reverse: what the operator typed in their zone, as the ISO instant the
 * server stores. Null when the input is empty or not a wall-clock time.
 */
export function localInputToIso(value: string): string | null {
  if (value.trim() === "") return null;
  const parsed = Temporal.PlainDateTime.from(value, { overflow: "reject" });
  return parsed.toZonedDateTime(viewerZone()).toInstant().toString();
}

/** Now, rounded up to the next whole hour in the viewer's zone, as an ISO instant. */
export function nextWholeHourIso(): string {
  const now = Temporal.Now.zonedDateTimeISO(viewerZone());
  return now.round({ smallestUnit: "hour", roundingMode: "ceil" }).toInstant().toString();
}

/** An instant plus a duration, as an ISO instant. */
export function addToIso(iso: string, duration: Temporal.DurationLike): string {
  return Temporal.Instant.from(iso).add(duration).toString();
}

/** "60s", "5m", "1h", "24h" for a check interval. */
export function formatInterval(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

/** Whether `iso` is before now. */
export function isPast(iso: string): boolean {
  return Temporal.Instant.compare(Temporal.Instant.from(iso), Temporal.Now.instant()) < 0;
}
