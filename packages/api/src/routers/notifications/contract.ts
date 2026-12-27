/**
 * Notification channels oRPC contract. Mirrors the backups contract: branded
 * `zId(...)` inputs, hand-rolled output schemas (channels carry computed
 * delivery stats + a masked target, never the secret), a stable tag/basePath
 * for the OpenAPI doc.
 */
import { oc } from "@orpc/contract";
import { ID_PREFIX, zId } from "@otterdeploy/shared/id";
import { INBOX_SUBJECT_KINDS } from "@otterdeploy/shared/inbox-subject";
import * as z from "zod";

import { projectRefs } from "../../authz/project-refs";
import { zJsonObject } from "../../lib/z-json";
import { EVENT_IDS } from "./events";

const tag = "notifications";
const basePath = "/notifications";

const channelIdField = zId(ID_PREFIX.notificationChannel);
const notificationIdField = zId(ID_PREFIX.notification);

const channelKind = z.enum([
  "slack",
  "discord",
  "email",
  "webhook",
  "telegram",
  "pagerduty",
  "push",
]);

// Effective display status: `warn` (degraded) is derived from recent
// delivery failures, not stored.
const channelStatus = z.enum(["active", "paused", "disconnected", "warn"]);

const eventId = z.enum(EVENT_IDS);

// ─── Output schemas ──────────────────────────────────────────────────────

/** A channel as the UI sees it. Masked target, computed stats, no secret. */
const channelSchema = z.object({
  id: channelIdField,
  kind: channelKind,
  name: z.string(),
  /** Masked for display (full value never leaves the server for secrets). */
  target: z.string(),
  transport: z.string(),
  config: zJsonObject,
  status: channelStatus,
  events7d: z.number(),
  lastDelivery: z.string().nullable(),
  failed24h: z.number(),
  /** Human note shown on the card when degraded. */
  note: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const subscriptionSchema = z.object({
  channelId: channelIdField,
  eventId,
});

const deliveryIdField = zId(ID_PREFIX.notificationDelivery);

/** One row of a channel's append-only delivery log. `eventId` is a plain
 * string (not the catalog enum): test sends log as "test.ping", which is
 * deliberately outside the subscribable catalog. */
const deliveryItemSchema = z.object({
  id: deliveryIdField,
  eventId: z.string(),
  status: z.enum(["delivered", "failed"]),
  /** Provider error for failed attempts, null when delivered. */
  error: z.string().nullable(),
  createdAt: z.date(),
});

/** Per-event delivered/failed counts over the trailing 7 days. */
const deliveryBreakdownSchema = z.object({
  eventId: z.string(),
  delivered: z.number(),
  failed: z.number(),
});

/** One in-app inbox entry: the caller's own `notification` row. */
const inboxItemSchema = z.object({
  id: notificationIdField,
  title: z.string(),
  message: z.string(),
  /**
   * Structured context written by the platform-event fan-out: `eventId` plus
   * display strings (resource, project, deploymentId, …). Drives the severity
   * dot and the expandable detail rows in the header-bell popover. Null for
   * plain `notification.send` rows that carried no payload.
   */
  data: zJsonObject.nullable(),
  /** Null until the user reads it. */
  readAt: z.date().nullable(),
  createdAt: z.date(),
});

const inboxSubjectSchema = z.object({
  kind: z.enum(INBOX_SUBJECT_KINDS),
  id: z.string(),
  label: z.string(),
  project: z.string().optional(),
});

/**
 * Something that is still true and still yours to deal with: a pressure
 * warning without its clear, a failed deploy without a later success, a
 * degraded service not yet recovered. Derived server-side from the rows
 * (notifications/conditions.ts); `occurrenceIds` are the rows it folded, so
 * the client can mark them read as one and they are never also listed as
 * history.
 */
const openConditionSchema = z.object({
  key: z.string(),
  eventId: z.string(),
  severity: z.enum(["warn", "err"]),
  title: z.string(),
  message: z.string(),
  subject: inboxSubjectSchema.nullable(),
  occurrenceIds: z.array(notificationIdField),
  count: z.number(),
  firstAt: z.date(),
  lastAt: z.date(),
  unread: z.boolean(),
  unreadCount: z.number(),
  /** The one mutation the inbox can run itself; everything else is a link. */
  action: z
    .object({
      kind: z.literal("reclaim"),
      target: z.enum(["images", "build-cache", "branch-pool"]),
    })
    .nullable(),
  /** The newest occurrence's payload, for deep links (deploymentId, …). */
  data: zJsonObject,
});

// ─── Inputs ────────────────────────────────────────────────────────────

const channelNotFound = {
  NOT_FOUND: { status: 404 as const, message: "Channel not found" as const },
};

/** An update that names a channel and nothing to change on it:
 *  it used to reach the database as an empty SET, an untyped 500. */
const nothingToChange = {
  NOTHING_TO_CHANGE: {
    status: 400 as const,
    message: "Nothing to change: pass at least one field to update." as const,
  },
};

const createChannelInput = z.object({
  kind: channelKind,
  name: z.string().min(1).max(120),
  target: z.string().min(1).max(2048),
  transport: z.string().max(120).optional(),
  config: zJsonObject.default({}),
  // Sensitive half (bot token, HMAC key, routing key). Encrypted at rest,
  // never returned.
  secret: z.string().max(4096).optional(),
});

const updateChannelInput = z.object({
  id: channelIdField,
  name: z.string().min(1).max(120).optional(),
  target: z.string().min(1).max(2048).optional(),
  transport: z.string().max(120).optional(),
  config: zJsonObject.optional(),
  // Omit / empty to leave the stored secret in place.
  secret: z.string().max(4096).optional(),
});

const channelIdInput = z.object({ id: channelIdField });

const toggleSubscriptionInput = z.object({
  channelId: channelIdField,
  eventId,
  enabled: z.boolean(),
});

const testResultSchema = z.object({ message: z.string() });

// ─── Contract ────────────────────────────────────────────────────────────

export const notificationsContract = {
  channels: {
    list: oc
      .route({ method: "GET", path: `${basePath}/channels`, tags: [tag] })
      .output(z.array(channelSchema)),

    create: oc
      .route({ method: "POST", path: `${basePath}/channels`, tags: [tag] })
      .input(createChannelInput)
      .output(channelSchema),

    update: oc
      .meta(projectRefs({ id: "none" }))
      .route({ method: "PATCH", path: `${basePath}/channels`, tags: [tag] })
      .input(updateChannelInput)
      .output(channelSchema)
      .errors({ ...channelNotFound, ...nothingToChange }),

    delete: oc
      .meta(projectRefs({ id: "none" }))
      .route({ method: "DELETE", path: `${basePath}/channels`, tags: [tag] })
      .input(channelIdInput)
      .output(channelIdInput)
      .errors(channelNotFound),

    pause: oc
      .meta(projectRefs({ id: "none" }))
      .route({ method: "POST", path: `${basePath}/channels/pause`, tags: [tag] })
      .input(channelIdInput)
      .output(channelSchema)
      .errors(channelNotFound),

    test: oc
      .meta(projectRefs({ id: "none" }))
      .route({ method: "POST", path: `${basePath}/channels/test`, tags: [tag] })
      .input(channelIdInput)
      .output(testResultSchema)
      .errors(channelNotFound),
  },

  // Per-channel delivery history: powers the "View deliveries" dialog on a
  // channel card. One call returns the 7d per-event breakdown plus a keyset-
  // paginated page of recent deliveries (cursor = last item's id).
  deliveries: oc
    .route({ method: "GET", path: `${basePath}/deliveries`, tags: [tag] })
    .input(
      z.object({
        channelId: channelIdField,
        limit: z.number().int().min(1).max(100).default(50),
        cursor: deliveryIdField.optional(),
      }),
    )
    .output(
      z.object({
        breakdown7d: z.array(deliveryBreakdownSchema),
        items: z.array(deliveryItemSchema),
        /** Pass back as `cursor` to fetch the next page; null = no more. */
        nextCursor: deliveryIdField.nullable(),
      }),
    )
    .errors(channelNotFound),

  subscriptions: {
    list: oc
      .route({ method: "GET", path: `${basePath}/subscriptions`, tags: [tag] })
      .output(z.array(subscriptionSchema)),

    toggle: oc
      .route({ method: "POST", path: `${basePath}/subscriptions`, tags: [tag] })
      .input(toggleSubscriptionInput)
      .output(toggleSubscriptionInput)
      .errors(channelNotFound),
  },

  // The caller's own in-app feed (the header bell's popover). User-scoped.
  // Rows belong to the session user, filtered to the active org + account-
  // level rows. One list call carries the unread count so the badge and the
  // popover share a single poll.
  inbox: {
    list: oc
      .route({ method: "GET", path: `${basePath}/inbox`, tags: [tag] })
      .input(z.object({ limit: z.number().int().min(1).max(50).default(20) }))
      .output(
        z.object({
          /** What still needs attention. Never overlaps `items`. */
          open: z.array(openConditionSchema),
          /** Settled history, newest first, capped at `limit`. */
          items: z.array(inboxItemSchema),
          /** Every unread row, open or settled, shown or not. */
          unread: z.number(),
        }),
      ),

    markRead: oc
      .meta(projectRefs({ id: "none" }))
      .route({ method: "POST", path: `${basePath}/inbox/read`, tags: [tag] })
      .input(z.object({ id: notificationIdField }))
      .output(z.object({ id: notificationIdField })),

    /** Every occurrence of a condition at once, when a card is dismissed. */
    markReadMany: oc
      .route({ method: "POST", path: `${basePath}/inbox/read-many`, tags: [tag] })
      .input(z.object({ ids: z.array(notificationIdField).min(1).max(500) }))
      .output(z.object({ updated: z.number() })),

    markAllRead: oc
      .route({ method: "POST", path: `${basePath}/inbox/read-all`, tags: [tag] })
      .output(z.object({ updated: z.number() })),
  },
};
