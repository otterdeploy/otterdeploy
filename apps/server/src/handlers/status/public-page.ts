/**
 * Public status page JSON: `GET /api/public/status/:organizationSlug/:pageSlug`.
 *
 * No session (the route sits under the identify middleware's `/api/public/**`
 * exclusion). The decision of what may be served, and of what a served page
 * may contain, is `readPublicStatusPage` in @otterdeploy/api; this handler only
 * adapts the Hono request and answers.
 *
 * `Cache-Control: no-store` per MONITORING.md §7.3: live state is never cached
 * by an intermediary, and a page that was just unpublished stops at once.
 * Browsers that render the page re-fetch on every view, which at the size of a
 * status page is the right trade.
 */
import type { EvlogVariables } from "evlog/hono";
import type { Context } from "hono";

import { readPublicStatusPage } from "@otterdeploy/api/routers/monitoring/public";
import { statusPageSlugSchema } from "@otterdeploy/shared/monitoring";

const UNAVAILABLE = { error: "status page unavailable" } as const;

export const publicStatusPageHandler = async (c: Context<EvlogVariables>) => {
  c.header("Cache-Control", "no-store");
  // A malformed slug is answered exactly like an unknown one: there is nothing
  // to learn from the difference.
  const pageSlug = statusPageSlugSchema.safeParse(c.req.param("pageSlug"));
  const organizationSlug = c.req.param("organizationSlug");
  if (!pageSlug.success || !organizationSlug) return c.json(UNAVAILABLE, 404);

  const page = await readPublicStatusPage(organizationSlug, pageSlug.data);
  if (!page) return c.json(UNAVAILABLE, 404);
  return c.json(page);
};
