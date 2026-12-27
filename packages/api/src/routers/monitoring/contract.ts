/**
 * Monitoring oRPC contract: the organization's checks, status pages (with
 * their components, custom domains and subscribers), incidents with their
 * update timeline, and maintenance windows.
 *
 * Every record is its own procedure family with its own `version` for
 * optimistic concurrency: an update names the version it read and gets a 409
 * when another session wrote first, so two people editing two checks never
 * block each other and two people editing one check never silently overwrite.
 *
 * Checks are run by ../../check-runner. Nothing here serves a custom domain or
 * emails a subscriber yet. The public page is
 * served by a plain HTTP route (apps/server, `/api/public/status/...`) off
 * `./public`, not by a procedure, because every procedure in this package is
 * authenticated by construction.
 *
 * Timestamps cross the wire as ISO-8601 strings (the tables read `timestamptz`
 * as strings), never as `Date`.
 */
import { oc } from "@orpc/contract";
import { ID_PREFIX, zId } from "@otterdeploy/shared/id";
import {
  accentColorSchema,
  applyCheckPairing,
  checkIntervalSchema,
  checkNameSchema,
  checkProtocolSchema,
  checkStateSchema,
  checkTargetSchema,
  checkTimeoutSchema,
  componentNameSchema,
  customDomainSchema,
  incidentMessageSchema,
  incidentStatusSchema,
  incidentTitleSchema,
  instantSchema,
  maintenanceMessageSchema,
  maintenanceTitleSchema,
  postmortemSchema,
  statusPageDescriptionSchema,
  statusPageNameSchema,
  statusPageSlugSchema,
  statusPageVisibilitySchema,
  subscriberEmailSchema,
  uptimeSchema,
} from "@otterdeploy/shared/monitoring";
import { Temporal } from "@otterdeploy/shared/temporal";
import * as z from "zod";

import { projectRefs } from "../../authz/project-refs";

/**
 * Every id in these inputs names an organization-level object (a check, a
 * page, an incident), never something a project owns. Each procedure declares
 * the ones it takes so a key limited to selected projects is not failed closed
 * on them (authz/project-refs.ts); the org-level `monitoring:*` permission
 * still gates the procedure.
 */
const refs = (...fields: string[]) =>
  projectRefs(Object.fromEntries(fields.map((field) => [field, "none" as const])));

const tag = "monitoring";
const basePath = "/monitoring";

const checkId = zId(ID_PREFIX.healthCheck);
const pageId = zId(ID_PREFIX.statusPage);
const componentId = zId(ID_PREFIX.statusPageComponent);
const domainId = zId(ID_PREFIX.statusPageDomain);
const subscriberId = zId(ID_PREFIX.statusPageSubscriber);
const incidentId = zId(ID_PREFIX.incident);
const incidentUpdateId = zId(ID_PREFIX.incidentUpdate);
const maintenanceId = zId(ID_PREFIX.maintenanceWindow);

/** The version a client read, named on every update so a stale write is refused. */
const version = z.number().int().positive();

const notFound = (what: string) =>
  ({ NOT_FOUND: { status: 404 as const, message: `${what} not found` } }) as const;

const conflict = {
  CONFLICT: {
    status: 409 as const,
    message: "This record changed since you loaded it. Reload and try again.",
  },
} as const;

/**
 * A record named in a request body (a check, a component) that is not this
 * organization's. The organization is the caller's own; the reference is the
 * mismatch, so it is a 403, never a 409.
 */
const foreignReference = (what: string) =>
  ({
    FORBIDDEN: { status: 403 as const, message: `That ${what} is not in this organization.` },
  }) as const;

const stamps = { createdAt: instantSchema, updatedAt: instantSchema };

// ─── Checks ───────────────────────────────────────────────────────────────

export const checkSchema = z.object({
  id: checkId,
  name: z.string(),
  protocol: checkProtocolSchema,
  target: z.string(),
  intervalSeconds: z.number().int(),
  timeoutMs: z.number().int(),
  enabled: z.boolean(),
  /** What the latest round said. Null until the first one finishes. */
  status: z
    .object({
      state: checkStateSchema,
      since: instantSchema,
      checkedAt: instantSchema,
      latencyMs: z.number().int().nullable(),
      message: z.string().nullable(),
    })
    .nullable(),
  /** The last 30 UTC days, today included. */
  uptime: uptimeSchema,
  version: z.number().int(),
  ...stamps,
});
export type CheckView = z.infer<typeof checkSchema>;

const checkFields = {
  name: checkNameSchema,
  protocol: checkProtocolSchema,
  target: checkTargetSchema,
  intervalSeconds: checkIntervalSchema,
  timeoutMs: checkTimeoutSchema,
  enabled: z.boolean(),
};

const createCheckInput = z
  .object({ ...checkFields, enabled: z.boolean().default(true) })
  .check(applyCheckPairing);

const updateCheckInput = z.object({
  id: checkId,
  version,
  name: checkFields.name.optional(),
  protocol: checkFields.protocol.optional(),
  target: checkFields.target.optional(),
  intervalSeconds: checkFields.intervalSeconds.optional(),
  timeoutMs: checkFields.timeoutMs.optional(),
  enabled: checkFields.enabled.optional(),
});

// ─── Status pages ─────────────────────────────────────────────────────────

export const statusPageComponentSchema = z.object({
  id: componentId,
  statusPageId: pageId,
  name: z.string(),
  position: z.number().int(),
  checkId: checkId.nullable(),
  version: z.number().int(),
  ...stamps,
});

export const statusPageDomainSchema = z.object({
  id: domainId,
  statusPageId: pageId,
  hostname: z.string(),
  verifiedAt: instantSchema.nullable(),
  createdAt: instantSchema,
});

export const statusPageSchema = z.object({
  id: pageId,
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  accent: z.string(),
  visibility: statusPageVisibilitySchema,
  publishedAt: instantSchema.nullable(),
  version: z.number().int(),
  ...stamps,
});

/** A page with everything a member may see of it. Subscribers are NOT here. */
export const statusPageDetailSchema = statusPageSchema.extend({
  components: z.array(statusPageComponentSchema),
  domains: z.array(statusPageDomainSchema),
});

/** The list row: the page plus how many parts it has. Counts, not addresses. */
export const statusPageListItemSchema = statusPageSchema.extend({
  componentCount: z.number().int().nonnegative(),
  domainCount: z.number().int().nonnegative(),
});

export const statusPageSubscriberSchema = z.object({
  id: subscriberId,
  statusPageId: pageId,
  email: z.string(),
  confirmedAt: instantSchema.nullable(),
  unsubscribedAt: instantSchema.nullable(),
  createdAt: instantSchema,
});

const createStatusPageInput = z.object({
  name: statusPageNameSchema,
  slug: statusPageSlugSchema,
  description: statusPageDescriptionSchema.default(""),
  accent: accentColorSchema.default("#315dd3"),
  visibility: statusPageVisibilitySchema.default("private"),
});

const updateStatusPageInput = z.object({
  id: pageId,
  version,
  name: statusPageNameSchema.optional(),
  slug: statusPageSlugSchema.optional(),
  description: statusPageDescriptionSchema.optional(),
  accent: accentColorSchema.optional(),
  visibility: statusPageVisibilitySchema.optional(),
});

const pageIdInput = z.object({ id: pageId });
const pageVersionInput = z.object({ id: pageId, version });

const createComponentInput = z.object({
  statusPageId: pageId,
  name: componentNameSchema,
  checkId: checkId.nullable().default(null),
});

const updateComponentInput = z.object({
  id: componentId,
  version,
  name: componentNameSchema.optional(),
  checkId: checkId.nullable().optional(),
  /** Zero-based target position within the page. */
  position: z.number().int().nonnegative().optional(),
});

const addDomainInput = z.object({ statusPageId: pageId, hostname: customDomainSchema });

const addSubscriberInput = z.object({ statusPageId: pageId, email: subscriberEmailSchema });

// ─── Incidents ────────────────────────────────────────────────────────────

export const incidentUpdateSchema = z.object({
  id: incidentUpdateId,
  incidentId,
  status: incidentStatusSchema,
  message: z.string(),
  createdAt: instantSchema,
});

export const incidentSchema = z.object({
  id: incidentId,
  title: z.string(),
  status: incidentStatusSchema,
  startedAt: instantSchema,
  resolvedAt: instantSchema.nullable(),
  postmortem: z.string(),
  componentIds: z.array(componentId),
  version: z.number().int(),
  ...stamps,
});

export const incidentDetailSchema = incidentSchema.extend({
  updates: z.array(incidentUpdateSchema),
});

const createIncidentInput = z.object({
  title: incidentTitleSchema,
  status: incidentStatusSchema.default("investigating"),
  /** The first update on the timeline. */
  message: incidentMessageSchema,
  componentIds: z.array(componentId).max(100).default([]),
  startedAt: instantSchema.optional(),
});

const updateIncidentInput = z.object({
  id: incidentId,
  version,
  title: incidentTitleSchema.optional(),
  postmortem: postmortemSchema.optional(),
  componentIds: z.array(componentId).max(100).optional(),
  startedAt: instantSchema.optional(),
});

const addIncidentUpdateInput = z.object({
  incidentId,
  version,
  status: incidentStatusSchema,
  message: incidentMessageSchema,
});

const incidentIdInput = z.object({ id: incidentId });
const incidentVersionInput = z.object({ id: incidentId, version });

// ─── Maintenance ──────────────────────────────────────────────────────────

export const maintenanceWindowSchema = z.object({
  id: maintenanceId,
  title: z.string(),
  message: z.string(),
  startsAt: instantSchema,
  endsAt: instantSchema,
  componentIds: z.array(componentId),
  version: z.number().int(),
  ...stamps,
});

const maintenanceRange = {
  startsAt: instantSchema,
  endsAt: instantSchema,
};

const createMaintenanceInput = z
  .object({
    title: maintenanceTitleSchema,
    message: maintenanceMessageSchema.default(""),
    ...maintenanceRange,
    componentIds: z.array(componentId).max(100).default([]),
  })
  .refine((v) => Temporal.Instant.compare(v.endsAt, v.startsAt) > 0, {
    path: ["endsAt"],
    message: "The window must end after it starts.",
  });

const updateMaintenanceInput = z.object({
  id: maintenanceId,
  version,
  title: maintenanceTitleSchema.optional(),
  message: maintenanceMessageSchema.optional(),
  startsAt: instantSchema.optional(),
  endsAt: instantSchema.optional(),
  componentIds: z.array(componentId).max(100).optional(),
});

const maintenanceVersionInput = z.object({ id: maintenanceId, version });

// ─── Contract ─────────────────────────────────────────────────────────────

const empty = z.object({}).optional();
const deleted = <T extends z.ZodType>(id: T) => z.object({ id });

export const monitoringContract = {
  checks: {
    list: oc
      .meta({ path: `${basePath}/checks`, tag, method: "GET" })
      .input(empty)
      .output(z.array(checkSchema)),
    create: oc
      .meta({ path: `${basePath}/checks`, tag, method: "POST" })
      .input(createCheckInput)
      .output(checkSchema),
    update: oc
      .errors({
        ...notFound("Check"),
        ...conflict,
        BAD_REQUEST: { status: 400, message: "This check is not valid." },
      })
      .meta({ ...refs("id"), path: `${basePath}/checks/{id}`, tag, method: "PATCH" })
      .input(updateCheckInput)
      .output(checkSchema),
    delete: oc
      .errors({ ...notFound("Check"), ...conflict })
      .meta({ ...refs("id"), path: `${basePath}/checks/{id}`, tag, method: "DELETE" })
      .input(z.object({ id: checkId, version }))
      .output(deleted(checkId)),
  },

  statusPages: {
    list: oc
      .meta({ path: `${basePath}/status-pages`, tag, method: "GET" })
      .input(empty)
      .output(z.array(statusPageListItemSchema)),
    get: oc
      .errors(notFound("Status page"))
      .meta({ ...refs("id"), path: `${basePath}/status-pages/{id}`, tag, method: "GET" })
      .input(pageIdInput)
      .output(statusPageDetailSchema),
    create: oc
      .errors({
        CONFLICT: { status: 409, message: "A status page with this slug already exists." },
      })
      .meta({ path: `${basePath}/status-pages`, tag, method: "POST" })
      .input(createStatusPageInput)
      .output(statusPageSchema),
    update: oc
      .errors({ ...notFound("Status page"), ...conflict })
      .meta({ ...refs("id"), path: `${basePath}/status-pages/{id}`, tag, method: "PATCH" })
      .input(updateStatusPageInput)
      .output(statusPageSchema),
    delete: oc
      .errors({ ...notFound("Status page"), ...conflict })
      .meta({ ...refs("id"), path: `${basePath}/status-pages/{id}`, tag, method: "DELETE" })
      .input(pageVersionInput)
      .output(deleted(pageId)),
    /** Makes the page readable at /status/<org>/<slug>. Admin/owner only. */
    publish: oc
      .errors({
        ...notFound("Status page"),
        ...conflict,
        PRECONDITION_FAILED: {
          status: 412,
          message: "Only a public page can be published. Set its visibility to public first.",
        },
      })
      .meta({ ...refs("id"), path: `${basePath}/status-pages/{id}/publish`, tag, method: "POST" })
      .input(pageVersionInput)
      .output(statusPageSchema),
    unpublish: oc
      .errors({ ...notFound("Status page"), ...conflict })
      .meta({ ...refs("id"), path: `${basePath}/status-pages/{id}/unpublish`, tag, method: "POST" })
      .input(pageVersionInput)
      .output(statusPageSchema),

    components: {
      create: oc
        .errors({ ...notFound("Status page"), ...foreignReference("check") })
        .meta({
          ...refs("statusPageId", "checkId"),
          path: `${basePath}/status-pages/{statusPageId}/components`,
          tag,
          method: "POST",
        })
        .input(createComponentInput)
        .output(statusPageComponentSchema),
      update: oc
        .errors({ ...notFound("Component"), ...conflict, ...foreignReference("check") })
        .meta({
          ...refs("id", "checkId"),
          path: `${basePath}/components/{id}`,
          tag,
          method: "PATCH",
        })
        .input(updateComponentInput)
        .output(statusPageComponentSchema),
      delete: oc
        .errors({ ...notFound("Component"), ...conflict })
        .meta({ ...refs("id"), path: `${basePath}/components/{id}`, tag, method: "DELETE" })
        .input(z.object({ id: componentId, version }))
        .output(deleted(componentId)),
    },

    domains: {
      add: oc
        .errors({
          ...notFound("Status page"),
          CONFLICT: {
            status: 409,
            message: "This hostname is already attached to a status page.",
          },
        })
        .meta({
          ...refs("statusPageId"),
          path: `${basePath}/status-pages/{statusPageId}/domains`,
          tag,
          method: "POST",
        })
        .input(addDomainInput)
        .output(statusPageDomainSchema),
      remove: oc
        .errors(notFound("Domain"))
        .meta({ ...refs("id"), path: `${basePath}/domains/{id}`, tag, method: "DELETE" })
        .input(z.object({ id: domainId }))
        .output(deleted(domainId)),
    },

    /** Personal data. Every procedure here needs `statusPage:subscribers`. */
    subscribers: {
      list: oc
        .errors(notFound("Status page"))
        .meta({
          ...refs("statusPageId"),
          path: `${basePath}/status-pages/{statusPageId}/subscribers`,
          tag,
          method: "GET",
        })
        .input(z.object({ statusPageId: pageId }))
        .output(z.array(statusPageSubscriberSchema)),
      add: oc
        .errors({
          ...notFound("Status page"),
          CONFLICT: { status: 409, message: "This address is already subscribed." },
        })
        .meta({
          ...refs("statusPageId"),
          path: `${basePath}/status-pages/{statusPageId}/subscribers`,
          tag,
          method: "POST",
        })
        .input(addSubscriberInput)
        .output(statusPageSubscriberSchema),
      remove: oc
        .errors(notFound("Subscriber"))
        .meta({ ...refs("id"), path: `${basePath}/subscribers/{id}`, tag, method: "DELETE" })
        .input(z.object({ id: subscriberId }))
        .output(deleted(subscriberId)),
    },
  },

  incidents: {
    list: oc
      .meta({ path: `${basePath}/incidents`, tag, method: "GET" })
      .input(empty)
      .output(z.array(incidentSchema)),
    get: oc
      .errors(notFound("Incident"))
      .meta({ ...refs("id"), path: `${basePath}/incidents/{id}`, tag, method: "GET" })
      .input(incidentIdInput)
      .output(incidentDetailSchema),
    create: oc
      .errors(foreignReference("component"))
      .meta({ ...refs("componentIds"), path: `${basePath}/incidents`, tag, method: "POST" })
      .input(createIncidentInput)
      .output(incidentDetailSchema),
    update: oc
      .errors({ ...notFound("Incident"), ...conflict, ...foreignReference("component") })
      .meta({
        ...refs("id", "componentIds"),
        path: `${basePath}/incidents/{id}`,
        tag,
        method: "PATCH",
      })
      .input(updateIncidentInput)
      .output(incidentDetailSchema),
    /** Appends to the timeline and moves the incident's status with it. */
    addUpdate: oc
      .errors({ ...notFound("Incident"), ...conflict })
      .meta({
        ...refs("incidentId"),
        path: `${basePath}/incidents/{incidentId}/updates`,
        tag,
        method: "POST",
      })
      .input(addIncidentUpdateInput)
      .output(incidentDetailSchema),
    delete: oc
      .errors({ ...notFound("Incident"), ...conflict })
      .meta({ ...refs("id"), path: `${basePath}/incidents/{id}`, tag, method: "DELETE" })
      .input(incidentVersionInput)
      .output(deleted(incidentId)),
  },

  maintenance: {
    list: oc
      .meta({ path: `${basePath}/maintenance`, tag, method: "GET" })
      .input(empty)
      .output(z.array(maintenanceWindowSchema)),
    create: oc
      .errors(foreignReference("component"))
      .meta({ ...refs("componentIds"), path: `${basePath}/maintenance`, tag, method: "POST" })
      .input(createMaintenanceInput)
      .output(maintenanceWindowSchema),
    update: oc
      .errors({
        ...notFound("Maintenance window"),
        ...conflict,
        ...foreignReference("component"),
        BAD_REQUEST: { status: 400, message: "The window must end after it starts." },
      })
      .meta({
        ...refs("id", "componentIds"),
        path: `${basePath}/maintenance/{id}`,
        tag,
        method: "PATCH",
      })
      .input(updateMaintenanceInput)
      .output(maintenanceWindowSchema),
    delete: oc
      .errors({ ...notFound("Maintenance window"), ...conflict })
      .meta({ ...refs("id"), path: `${basePath}/maintenance/{id}`, tag, method: "DELETE" })
      .input(maintenanceVersionInput)
      .output(deleted(maintenanceId)),
  },
};
