/**
 * The Deploy button for a service on a connected GitLab: the head of its
 * branch comes from that GitLab. GitHub may have a repository of the same
 * name, and is not asked, not even when the GitLab connection is gone.
 */
import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider, gitRepo } from "@otterdeploy/db/schema/git";
import { deployment, serviceResource } from "@otterdeploy/db/schema/project";
import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";

const askGithub = vi.hoisted(() => vi.fn());
const askGitlab = vi.hoisted(() => vi.fn());
const triggerDeploy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../git/github-app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../git/github-app")>()),
  fetchBranchHead: askGithub,
}));
vi.mock("../../../git/gitlab-repo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../git/gitlab-repo")>()),
  gitlabBranchHead: askGitlab,
}));
vi.mock("@otterdeploy/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@otterdeploy/jobs")>()),
  triggerDeploy,
}));
vi.mock("../../git/inspect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../git/inspect")>()),
  inspectRepoTree: async () => Result.err("not read in this test"),
}));
vi.mock("../../../lib/build-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/build-target")>()),
  resolveBuildTarget: async () => ({ serverId: null, serverName: null, lane: "default" }),
  buildTargetUnavailable: async () => null,
  buildTargetBlocker: () => null,
}));

const { enqueueGitBuild } = await import("../manifest-apply-git");
const { seedOrganization, seedProject, seedService, uniq } =
  await import("../../../__tests__/postgres-seed");
const { silentLog: log } = await import("../../../__tests__/silent-log");

it("builds the head of the branch on GitLab, and nothing without a connection", async () => {
  const organizationId = await seedOrganization("deploy-gitlab");
  const { projectId, mainEnvironmentId } = await seedProject(organizationId);
  const [provider] = await db
    .insert(gitProvider)
    .values({ organizationId, kind: "gitlab", displayName: "GitLab", host: "git.example.com" })
    .returning();
  const key = `gitlab:${uniq()}`;
  const [installation] = await db
    .insert(gitInstallation)
    .values({
      providerId: provider?.id ?? expect.fail("no provider"),
      installationId: key,
      accountLogin: "acme",
      accountType: "organization",
      repoSelection: "all",
    })
    .returning();
  const [repo] = await db
    .insert(gitRepo)
    .values({
      installationId: installation?.id,
      providerRepoId: `gitlab:${organizationId}:git.example.com:7`,
      fullName: "acme/tools/app",
      cloneUrl: "https://git.example.com/acme/tools/app.git",
    })
    .returning();
  const { resourceId } = await seedService({
    projectId,
    environmentId: mainEnvironmentId,
    name: `web-${uniq()}`,
  });
  await db
    .update(serviceResource)
    .set({ source: "git", gitRepoId: repo?.id, branch: "main" })
    .where(eq(serviceResource.resourceId, resourceId));
  const deploy = () =>
    enqueueGitBuild({ projectId, organizationId, resourceId, reason: "redeploy", log });
  const rows = () => db.select().from(deployment).where(eq(deployment.resourceId, resourceId));

  const sha = "a".repeat(40);
  askGitlab.mockResolvedValueOnce(
    Result.ok({ sha, message: "m", authorName: "dev", authorAvatar: null }),
  );
  expect((await deploy()).isOk()).toBe(true);
  expect(askGitlab).toHaveBeenCalledWith(key, "acme/tools/app", "main");
  expect(await rows()).toMatchObject([{ gitSha: sha, gitRef: "refs/heads/main" }]);

  // The provider is deleted: its repository rows stay, without a connection.
  await db.delete(gitProvider).where(eq(gitProvider.organizationId, organizationId));
  const { gitlabBranchHead } = await vi.importActual<typeof import("../../../git/gitlab-repo")>(
    "../../../git/gitlab-repo",
  );
  askGitlab.mockImplementation(gitlabBranchHead);
  const refused = await deploy();
  expect(refused.isErr() && refused.error).toContain("Connect GitLab again");
  expect(await rows()).toHaveLength(1);
  expect(askGithub).not.toHaveBeenCalled();
});
