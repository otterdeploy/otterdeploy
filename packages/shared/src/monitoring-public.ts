/**
 * The public status page: what an anonymous reader is allowed to be told.
 * Built by the server, parsed by the web, and strict in both directions so a
 * leak is a schema failure. Field schemas shared with the admin forms live in
 * ./monitoring.
 */
import * as z from "zod";

import {
  accentColorSchema,
  checkStateSchema,
  incidentStatusSchema,
  instantSchema,
  uptimeSchema,
} from "./monitoring";

/**
 * Everything a public status page is allowed to say, and nothing else. This is
 * the allowlist MONITORING.md §7.3 asks for: display names, sanitised incident
 * text, component names. No check targets, hostnames, subscriber addresses,
 * internal notes or ids of anything outside the page. The server builds it and
 * the web parses the response with it, so a leak on either side is a schema
 * failure, not a quiet extra field.
 */
export const publicIncidentUpdateSchema = z.object({
  id: z.string(),
  status: incidentStatusSchema,
  message: z.string(),
  at: instantSchema,
});

export const publicIncidentSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: incidentStatusSchema,
  startedAt: instantSchema,
  resolvedAt: instantSchema.nullable(),
  componentIds: z.array(z.string()),
  updates: z.array(publicIncidentUpdateSchema),
});

export const publicMaintenanceSchema = z.object({
  id: z.string(),
  title: z.string(),
  message: z.string(),
  startsAt: instantSchema,
  endsAt: instantSchema,
  componentIds: z.array(z.string()),
});

export const publicStatusPageSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
  accent: accentColorSchema,
  components: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      /** Null when no check stands behind it, so nothing is claimed. Never says why it is down. */
      live: z.strictObject({ state: checkStateSchema, uptime: uptimeSchema }).nullable(),
    }),
  ),
  incidents: z.array(publicIncidentSchema),
  maintenance: z.array(publicMaintenanceSchema),
  /** When the page was last published, so the reader can judge freshness. */
  publishedAt: instantSchema,
});
export type PublicStatusPage = z.infer<typeof publicStatusPageSchema>;

/** Days of uptime shown per component. */
export const PUBLIC_UPTIME_DAYS = 90;
/** Resolved incidents stay on the public page this long after resolution. */
export const PUBLIC_RESOLVED_INCIDENT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Finished maintenance stays on the public page this long after its end. */
export const PUBLIC_PAST_MAINTENANCE_WINDOW_MS = 24 * 60 * 60 * 1000;
