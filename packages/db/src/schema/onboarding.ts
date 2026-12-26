import type { JsonObject } from "@otterdeploy/shared/json";

import { ID_PREFIX, createId, type OnboardingId, type ProjectId } from "@otterdeploy/shared/id";
import { jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

import { organization } from "./auth";
import { project } from "./project";

// The first-run onboarding guide's progress: one row per organization, written
// as the person moves through the guide so a reload or another device opens
// the page they left. `state` holds the guide's answers (picked repositories,
// accepted and corrected rows, removed proposals, drafted invites). It never
// holds a secret value: a secret typed into the guide lives in the browser
// until launch and is written straight into the service's env there.
//
// `launchedAt` closes the guide. Launch creates the project through the
// manifest pipeline; `projectId` points at it so a second launch (a double
// click, a retry after a dropped response) returns the same project.
export const onboarding = pgTable(
  "onboarding",
  {
    id: text("id")
      .primaryKey()
      .$type<OnboardingId>()
      .$defaultFn(() => createId(ID_PREFIX.onboarding)),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The guide page to resume on, e.g. "repos", "services". */
    page: text("page").notNull(),
    state: jsonb("state").$type<JsonObject>().notNull().default({}),
    projectId: text("project_id")
      .$type<ProjectId>()
      .references(() => project.id, { onDelete: "set null" }),
    launchedAt: timestamp("launched_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (t) => [uniqueIndex("onboarding_organization_unique").on(t.organizationId)],
);
