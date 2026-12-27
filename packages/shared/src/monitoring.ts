/**
 * Monitoring control-plane vocabulary: the enums and per-field schemas that the
 * API contract validates with and the web forms validate against, so a field
 * refused on the server is refused the same way, with the same words, beside
 * the input.
 *
 * The states a check can be in live here too; the check runner
 * (packages/api/src/check-runner) is what produces them.
 */

import * as z from "zod";

import { Temporal } from "./temporal";

// ─── Checks ───────────────────────────────────────────────────────────────

/** What the control plane can run today (packages/api/src/check-runner). */
export const CHECK_PROTOCOLS = ["http", "tcp", "dns", "tls"] as const;
export type CheckProtocol = (typeof CHECK_PROTOCOLS)[number];

export const CHECK_PROTOCOL_LABEL: Record<CheckProtocol, string> = {
  http: "HTTP",
  tcp: "TCP",
  dns: "DNS",
  tls: "TLS",
};

/**
 * up: the last round answered. degraded: it answers, but something needs
 * attention (a certificate about to expire). down: a round failed twice in a
 * row. unknown: never run, or it cannot be run (the target is not allowed).
 */
export const CHECK_STATES = ["up", "degraded", "down", "unknown"] as const;
export type CheckState = (typeof CHECK_STATES)[number];
export const checkStateSchema = z.enum(CHECK_STATES);

export const CHECK_STATE_LABEL: Record<CheckState, string> = {
  up: "Up",
  degraded: "Degraded",
  down: "Down",
  unknown: "Unknown",
};

/** One UTC day of a check. `state` is the worst seen; `percent` is null when nothing was measured. */
export const uptimeDaySchema = z.object({
  date: z.iso.date(),
  state: checkStateSchema,
  percent: z.number().nullable(),
});
export type UptimeDay = z.infer<typeof uptimeDaySchema>;

export const uptimeSchema = z.object({
  /** Time answering over time measured, maintenance left out. */
  percent: z.number().nullable(),
  days: z.array(uptimeDaySchema),
});
export type Uptime = z.infer<typeof uptimeSchema>;

export const CHECK_INTERVAL_MIN_SECONDS = 30;
export const CHECK_INTERVAL_MAX_SECONDS = 86_400;
export const CHECK_TIMEOUT_MIN_MS = 1_000;
export const CHECK_TIMEOUT_MAX_MS = 60_000;

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_PORT_RE = /^(?<host>[^:]+)(?::(?<port>\d{1,5}))?$/;

function isHostname(value: string): boolean {
  return HOSTNAME_RE.test(value);
}

/** `host` or `host:port`, lowercase ASCII. */
function isHostWithOptionalPort(value: string, portRequired: boolean): boolean {
  const match = HOST_PORT_RE.exec(value);
  const host = match?.groups?.host;
  const port = match?.groups?.port;
  if (!host || !isHostname(host)) return false;
  if (port === undefined) return !portRequired;
  const n = Number(port);
  return n >= 1 && n <= 65_535;
}

function isHttpUrl(value: string): boolean {
  const parsed = z.url({ protocol: /^https?$/ }).safeParse(value);
  return parsed.success;
}

export const checkNameSchema = z
  .string()
  .trim()
  .min(1, "Give the check a name.")
  .max(120, "Keep the name under 120 characters.");

/**
 * The target, validated for the protocol it is probed with.
 *
 * Refined on the pair rather than per field: the same string is a valid TCP
 * target and an invalid HTTP one, so the message has to know which was meant.
 */
export const checkTargetSchema = z.string().trim().min(1, "Enter a target.").max(2048);

export function checkTargetIssue(protocol: CheckProtocol, target: string): string | null {
  switch (protocol) {
    case "http":
      return isHttpUrl(target) ? null : "Enter a full URL starting with http:// or https://.";
    case "tcp":
      return isHostWithOptionalPort(target.toLowerCase(), true)
        ? null
        : "Enter a hostname and port, like db.example.com:5432.";
    case "tls":
      return isHostWithOptionalPort(target.toLowerCase(), false)
        ? null
        : "Enter a hostname, optionally with a port, like example.com or example.com:8443.";
    case "dns":
      return isHostname(target.toLowerCase()) ? null : "Enter a hostname, like example.com.";
  }
}

export const checkIntervalSchema = z
  .number({ error: "Enter the interval in seconds." })
  .int("Whole seconds only.")
  .min(CHECK_INTERVAL_MIN_SECONDS, `At least ${CHECK_INTERVAL_MIN_SECONDS} seconds.`)
  .max(CHECK_INTERVAL_MAX_SECONDS, "At most 24 hours (86400 seconds).");

export const checkTimeoutSchema = z
  .number({ error: "Enter the timeout in milliseconds." })
  .int("Whole milliseconds only.")
  .min(CHECK_TIMEOUT_MIN_MS, "At least 1000 ms.")
  .max(CHECK_TIMEOUT_MAX_MS, "At most 60000 ms.");

export const checkProtocolSchema = z.enum(CHECK_PROTOCOLS);

/**
 * The rules that span two fields of one check: the target must suit the
 * protocol, and the timeout must fit inside the interval. Each issue names the
 * field it belongs to so a form shows it under that input and the API reports
 * it in the same words. Shared so a PATCH that changes one field is judged
 * against the stored value of the other.
 */
export function checkPairingIssues(check: {
  protocol: CheckProtocol;
  target: string;
  intervalSeconds: number;
  timeoutMs: number;
}): { path: "target" | "timeoutMs"; message: string }[] {
  const issues: { path: "target" | "timeoutMs"; message: string }[] = [];
  const target = checkTargetIssue(check.protocol, check.target);
  if (target) issues.push({ path: "target", message: target });
  if (check.timeoutMs > check.intervalSeconds * 1000) {
    issues.push({ path: "timeoutMs", message: "The timeout cannot be longer than the interval." });
  }
  return issues;
}

/** zod `.check` body that applies {@link checkPairingIssues} to a parsed check. */
export function applyCheckPairing(ctx: {
  value: { protocol: CheckProtocol; target: string; intervalSeconds: number; timeoutMs: number };
  issues: z.core.$ZodRawIssue[];
}): void {
  for (const issue of checkPairingIssues(ctx.value)) {
    ctx.issues.push({
      code: "custom",
      path: [issue.path],
      message: issue.message,
      input: ctx.value,
    });
  }
}

/** One check as a form submits it. */
export const checkFormSchema = z
  .object({
    name: checkNameSchema,
    protocol: checkProtocolSchema,
    target: checkTargetSchema,
    intervalSeconds: checkIntervalSchema,
    timeoutMs: checkTimeoutSchema,
    enabled: z.boolean(),
  })
  .check(applyCheckPairing);
export type CheckFormValues = z.infer<typeof checkFormSchema>;

// ─── Status pages ─────────────────────────────────────────────────────────

export const STATUS_PAGE_VISIBILITIES = ["public", "private"] as const;
export type StatusPageVisibility = (typeof STATUS_PAGE_VISIBILITIES)[number];
export const statusPageVisibilitySchema = z.enum(STATUS_PAGE_VISIBILITIES);

/** The path segment of the page's URL: `/status/<org>/<slug>`. */
export const statusPageSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "Enter a URL slug.")
  .max(63, "Keep the slug under 64 characters.")
  .regex(
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
    "Lowercase letters, digits and hyphens only; it cannot start or end with a hyphen.",
  );

export const statusPageNameSchema = z
  .string()
  .trim()
  .min(1, "Give the page a name.")
  .max(120, "Keep the name under 120 characters.");

export const statusPageDescriptionSchema = z
  .string()
  .trim()
  .max(1000, "Keep the description under 1000 characters.");

export const accentColorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, "Use a six-digit hex colour, like #315dd3.");

export const statusPageFormSchema = z.object({
  name: statusPageNameSchema,
  slug: statusPageSlugSchema,
  description: statusPageDescriptionSchema,
  accent: accentColorSchema,
  visibility: statusPageVisibilitySchema,
});
export type StatusPageFormValues = z.infer<typeof statusPageFormSchema>;

export const componentNameSchema = z
  .string()
  .trim()
  .min(1, "Give the component a name.")
  .max(120, "Keep the name under 120 characters.");

/**
 * A custom hostname, normalised the way MONITORING.md §7.3 asks: lowercase,
 * ASCII, no scheme or path. Unicode labels are refused rather than silently
 * punycoded; IDNA mapping is not implemented.
 */
export const customDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "Enter a hostname.")
  .max(253, "Hostnames are at most 253 characters.")
  .refine((value) => !/^[a-z]+:\/\//.test(value) && !value.includes("/"), {
    message: "Enter only the hostname, without https:// or a path.",
  })
  .refine((value) => value.includes("."), {
    message: "Enter a full hostname, like status.example.com.",
  })
  .refine(isHostname, { message: "Use letters, digits, hyphens and dots only." });

export const subscriberEmailSchema = z
  .email("Enter a valid email address.")
  .trim()
  .toLowerCase()
  .max(320);

// ─── Incidents ────────────────────────────────────────────────────────────

/** OpenStatus-style report states (MONITORING.md §1.2). */
export const INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const incidentStatusSchema = z.enum(INCIDENT_STATUSES);

export const INCIDENT_STATUS_LABEL: Record<IncidentStatus, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

export const incidentTitleSchema = z
  .string()
  .trim()
  .min(1, "Give the incident a title.")
  .max(200, "Keep the title under 200 characters.");

export const incidentMessageSchema = z
  .string()
  .trim()
  .min(1, "Write the update your readers will see.")
  .max(5000, "Keep an update under 5000 characters.");

export const postmortemSchema = z
  .string()
  .trim()
  .max(20_000, "Keep the postmortem under 20000 characters.");

// ─── Maintenance ──────────────────────────────────────────────────────────

export const maintenanceTitleSchema = z
  .string()
  .trim()
  .min(1, "Give the window a title.")
  .max(200, "Keep the title under 200 characters.");

export const maintenanceMessageSchema = z
  .string()
  .trim()
  .max(5000, "Keep the notice under 5000 characters.");

/** An absolute instant on the wire. */
export const instantSchema = z.iso.datetime({ offset: true, message: "Enter a date and time." });

export const maintenanceFormSchema = z
  .object({
    title: maintenanceTitleSchema,
    message: maintenanceMessageSchema,
    startsAt: instantSchema,
    endsAt: instantSchema,
    componentIds: z.array(z.string()),
  })
  .check((ctx) => {
    if (
      Temporal.Instant.compare(
        Temporal.Instant.from(ctx.value.endsAt),
        Temporal.Instant.from(ctx.value.startsAt),
      ) <= 0
    ) {
      ctx.issues.push({
        code: "custom",
        path: ["endsAt"],
        message: "The window must end after it starts.",
        input: ctx.value,
      });
    }
  });
export type MaintenanceFormValues = z.infer<typeof maintenanceFormSchema>;
