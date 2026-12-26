import type { OrganizationId, ProjectId } from "@otterdeploy/shared/id";
import type { JsonObject } from "@otterdeploy/shared/json";

import { db } from "@otterdeploy/db";
import { onboarding, project } from "@otterdeploy/db/schema";
import { eq } from "drizzle-orm";

import { ONBOARDING_PAGES, type OnboardingPage } from "./contract";

export interface OnboardingProgress {
  page: OnboardingPage | null;
  state: JsonObject;
  launchedAt: Date | null;
  projectId: ProjectId | null;
  projectSlug: string | null;
}

const isPage = (value: string): value is OnboardingPage =>
  ONBOARDING_PAGES.some((page) => page === value);

/** The workspace's guide progress, or an empty one when it never started. */
export async function readProgress(organizationId: OrganizationId): Promise<OnboardingProgress> {
  const [row] = await db
    .select({
      page: onboarding.page,
      state: onboarding.state,
      launchedAt: onboarding.launchedAt,
      projectId: onboarding.projectId,
      projectSlug: project.slug,
    })
    .from(onboarding)
    .leftJoin(project, eq(project.id, onboarding.projectId))
    .where(eq(onboarding.organizationId, organizationId))
    .limit(1)
    .$withCache(false);
  if (!row) return { page: null, state: {}, launchedAt: null, projectId: null, projectSlug: null };
  return {
    page: isPage(row.page) ? row.page : null,
    state: row.state,
    launchedAt: row.launchedAt,
    projectId: row.projectId,
    projectSlug: row.projectSlug,
  };
}

/** Save where the person is. Refused once launched: the guide is closed and a
 *  late save from a second tab must not reopen it. */
export async function writeProgress(
  organizationId: OrganizationId,
  input: { page: OnboardingPage; state: JsonObject },
): Promise<"saved" | "launched"> {
  const existing = await readProgress(organizationId);
  if (existing.launchedAt) return "launched";
  await db
    .insert(onboarding)
    .values({ organizationId, page: input.page, state: input.state })
    .onConflictDoUpdate({
      target: onboarding.organizationId,
      set: { page: input.page, state: input.state },
    });
  return "saved";
}

/** Record the launch: the project it created (or none) closes the guide. */
export async function markLaunched(
  organizationId: OrganizationId,
  projectId: ProjectId | null,
): Promise<void> {
  await db
    .insert(onboarding)
    .values({ organizationId, page: "summary", projectId, launchedAt: new Date() })
    .onConflictDoUpdate({
      target: onboarding.organizationId,
      set: { page: "summary", projectId, launchedAt: new Date() },
    });
}
