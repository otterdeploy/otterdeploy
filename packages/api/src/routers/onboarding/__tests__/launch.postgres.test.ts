import type { OrganizationId } from "@otterdeploy/shared/id";

/**
 * The onboarding launch against a migrated Postgres.
 *
 *  - Launch creates one project with the guide's ledger key, saves the plan as
 *    its manifest and closes the guide; the apply runs after the response.
 *  - A second launch (a double click, a retry after a dropped response)
 *    returns the first project instead of creating another, and resumes an
 *    apply that never finished.
 *  - A repository the workspace does not own is refused before anything is
 *    created.
 *  - Progress can no longer be saved once the guide is launched.
 *
 * The apply itself is the manifest pipeline's business (and needs a runtime);
 * here it is replaced by a recorder.
 */
import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider, gitRepo, project } from "@otterdeploy/db/schema";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";

import type { LaunchInput } from "../contract";

import { seedOrganization, uniq } from "../../../__tests__/postgres-seed";
import { launchOnboarding } from "../launch";
import { readProgress, writeProgress } from "../queries";

const applied = vi.hoisted((): { calls: string[] } => ({ calls: [] }));

vi.mock("../../project/manifest-apply", () => ({
  applyManifest: async (input: { projectId: string }) => {
    applied.calls.push(input.projectId);
    return { appliedCount: 0, skipped: [], lastAppliedAt: "", rollouts: [] };
  },
}));

async function seedRepo(organizationId: OrganizationId, fullName: string) {
  const suffix = uniq();
  const [provider] = await db
    .insert(gitProvider)
    .values({ organizationId, kind: "github", displayName: "GitHub" })
    .returning({ id: gitProvider.id });
  if (!provider) throw new Error("provider insert returned no row");
  const [installation] = await db
    .insert(gitInstallation)
    .values({
      providerId: provider.id,
      installationId: `inst-${suffix}`,
      accountLogin: fullName.split("/")[0] ?? "acme",
      accountType: "organization",
      repoSelection: "selected",
    })
    .returning({ id: gitInstallation.id });
  if (!installation) throw new Error("installation insert returned no row");
  await db.insert(gitRepo).values({
    installationId: installation.id,
    providerRepoId: `repo-${suffix}`,
    fullName,
    defaultBranch: "main",
    isPrivate: true,
    cloneUrl: `https://github.com/${fullName}.git`,
  });
}

const plan = (repo: string, projectName: string): LaunchInput => ({
  projectName,
  databases: [{ name: "postgres", engine: "postgres" }],
  services: [
    {
      name: "web",
      repo,
      branch: "main",
      sourceSubdir: "apps/web",
      builder: "auto",
      dockerfilePath: null,
      port: 3000,
      watchPatterns: ["apps/web/**"],
      env: { DATABASE_URL: "${database:postgres.url}", SESSION_SECRET: "s3cr3t" },
      secrets: ["SESSION_SECRET"],
    },
  ],
});

describe("launchOnboarding", () => {
  it("creates one project from the plan, closes the guide and applies after", async () => {
    const orgId = await seedOrganization("onb-launch");
    const repo = `acme-${uniq()}/storefront`;
    await seedRepo(orgId, repo);
    await writeProgress(orgId, { page: "summary", state: { repoIds: [] } });

    const name = `Storefront ${uniq()}`;
    const first = await launchOnboarding({
      organizationId: orgId,
      plan: plan(repo, name),
      actorUserId: null,
    });
    expect(first.isOk()).toBe(true);
    const launched = first.unwrap();
    expect(launched.alreadyLaunched).toBe(false);

    const [row] = await db
      .select({
        importedFrom: project.importedFrom,
        manifest: project.manifest,
        version: project.manifestVersion,
      })
      .from(project)
      .where(eq(project.id, launched.projectId));
    expect(row?.importedFrom).toBe(`onboarding:${orgId}`);
    expect(row?.version).toBe(1);
    expect(row?.manifest).toMatchObject({
      project: launched.projectSlug,
      services: { web: { repo, sourceSubdir: "apps/web", secrets: ["SESSION_SECRET"] } },
      databases: { postgres: { engine: "postgres" } },
    });

    const progress = await readProgress(orgId);
    expect(progress.launchedAt).not.toBeNull();
    expect(progress.projectSlug).toBe(launched.projectSlug);
    await vi.waitFor(() => expect(applied.calls).toContain(launched.projectId));

    // Closed: a late save from a second tab cannot reopen it.
    expect(await writeProgress(orgId, { page: "team", state: {} })).toBe("launched");

    // A repeat returns the same project and resumes the never-recorded apply.
    const callsBefore = applied.calls.length;
    const again = await launchOnboarding({
      organizationId: orgId,
      plan: plan(repo, name),
      actorUserId: null,
    });
    expect(again.unwrap()).toMatchObject({ projectId: launched.projectId, alreadyLaunched: true });
    const projects = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.organizationId, orgId));
    expect(projects).toHaveLength(1);
    await vi.waitFor(() => expect(applied.calls.length).toBe(callsBefore + 1));
  });

  it("refuses a repository the workspace does not own, creating nothing", async () => {
    const orgId = await seedOrganization("onb-norepo");
    const result = await launchOnboarding({
      organizationId: orgId,
      plan: plan(`stranger-${uniq()}/app`, `App ${uniq()}`),
      actorUserId: null,
    });
    expect(result.isErr() && result.error._tag).toBe("LaunchRepoNotFoundError");
    const projects = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.organizationId, orgId));
    expect(projects).toHaveLength(0);
    expect((await readProgress(orgId)).launchedAt).toBeNull();
  });
});
