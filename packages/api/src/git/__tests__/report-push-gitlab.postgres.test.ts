/**
 * A reported push when GitHub and a connected GitLab both have a repository of
 * that name. The report's `host` decides, and a report without one means what
 * it always did.
 */
import type { GitRepoId } from "@otterdeploy/shared/id";

import { call, ORPCError } from "@orpc/server";
import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider, gitRepo } from "@otterdeploy/db/schema/git";
import { deployment, serviceResource } from "@otterdeploy/db/schema/project";
import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const sha = (letter: string) => letter.repeat(40);
const hosts = vi.hoisted(() => ({
  /** Commits of `main`, oldest first. */
  github: new Array<string>(),
  gitlab: new Array<string>(),
  asked: new Array<string>(),
}));
const answerFrom = vi.hoisted(() => (host: "github" | "gitlab", ref: string) => {
  hosts.asked.push(host);
  const found = ref === "main" ? hosts[host].at(-1) : hosts[host].find((c) => c === ref);
  return found ? { sha: found, message: null, authorName: null, authorAvatar: null } : null;
});
const relate = vi.hoisted(() => (host: "github" | "gitlab", base: string, head: string) => {
  const [b, h] = [hosts[host].indexOf(base), hosts[host].indexOf(head)];
  if (b === -1 || h === -1) return null;
  return h > b ? ("ahead" as const) : h === b ? ("identical" as const) : ("behind" as const);
});

vi.mock("../github-app-repos", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github-app-repos")>()),
  fetchBranchHead: async (_id: string | null, _owner: string, _repo: string, ref: string) => {
    const head = answerFrom("github", ref);
    if (!head) throw new Error("no such ref");
    return head;
  },
}));
vi.mock("../github-compare", () => ({
  compareCommits: async (input: { base: string; head: string }) => {
    const status = relate("github", input.base, input.head);
    return Result.ok(status && { status, files: null });
  },
}));
vi.mock("../gitlab-repo", () => ({
  gitlabBranchHead: async (_id: string, _project: string, ref: string) => {
    const head = answerFrom("gitlab", ref);
    return head ? Result.ok(head) : Result.err(new Error("no such ref"));
  },
  gitlabRelation: async (_id: string, _project: string, base: string, head: string) =>
    Result.ok(relate("gitlab", base, head)),
  gitlabChangedFiles: async () => ["apps/api/main.ts"],
}));
vi.mock("@otterdeploy/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@otterdeploy/jobs")>()),
  triggerDeploy: async () => undefined,
}));
vi.mock("../../routers/project/deployments-emit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../routers/project/deployments-emit")>()),
  emitDeployStarted: async () => undefined,
}));
vi.mock("../../routers/git/inspect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../routers/git/inspect")>()),
  inspectRepoTree: async () => Result.err("not read in this test"),
}));

const { createKeyContext } = await import("../../__tests__/postgres-actors");
const { seedGitRepo, seedOrganization, seedProject, seedService, uniq } =
  await import("../../__tests__/postgres-seed");
const { appRouter } = await import("../../routers");

/** One organization that has `repository` on GitHub and on its GitLab, and a
 *  service on each. */
async function seedBoth(name = "app") {
  const organizationId = await seedOrganization("both");
  const { projectId, mainEnvironmentId } = await seedProject(organizationId);
  const repository = `acme-${uniq()}/${name}`;
  const onGithub = await seedGitRepo(organizationId, repository);
  const [provider] = await db
    .insert(gitProvider)
    .values({ organizationId, kind: "gitlab", displayName: "GitLab", host: "git.example.com" })
    .returning();
  const [installation] = await db
    .insert(gitInstallation)
    .values({
      providerId: provider?.id ?? expect.fail("no provider"),
      installationId: `gitlab:${uniq()}`,
      accountLogin: "acme",
      accountType: "organization",
      repoSelection: "all",
    })
    .returning();
  const [onGitlab] = await db
    .insert(gitRepo)
    .values({
      installationId: installation?.id,
      providerRepoId: `gitlab:${organizationId}:git.example.com:7`,
      fullName: repository,
      cloneUrl: `https://git.example.com/${repository}.git`,
    })
    .returning();
  const follow = async (service: string, gitRepoId: GitRepoId, watchPatterns?: string[]) => {
    const { resourceId } = await seedService({
      projectId,
      environmentId: mainEnvironmentId,
      name: service,
    });
    await db
      .update(serviceResource)
      .set({
        source: "git",
        gitRepoId,
        branch: "main",
        buildConfig: { builder: "auto", watchPatterns },
      })
      .where(eq(serviceResource.resourceId, resourceId));
    return resourceId;
  };
  return {
    repository,
    follow,
    onGithub,
    onGitlab: onGitlab?.id ?? expect.fail("no repo"),
    key: createKeyContext(organizationId, [projectId]),
  };
}

type World = Awaited<ReturnType<typeof seedBoth>>;

const report = async (w: World, over: { host?: string; commit?: string; before?: string } = {}) => {
  const input = { repository: w.repository, branch: "main", commit: sha("c"), ...over };
  const tried = await Result.tryPromise({
    try: () =>
      call(appRouter.git.reportPush, input, { context: w.key, path: ["git", "reportPush"] }),
    catch: (cause) => (cause instanceof ORPCError ? String(cause.code) : String(cause)),
  });
  return tried.isErr()
    ? tried.error
    : Object.fromEntries(tried.value.services.map((s) => [s.service, s.outcome]));
};

beforeEach(() => {
  Object.assign(hosts, {
    github: [sha("a"), sha("b"), sha("c")],
    gitlab: [sha("a"), sha("b"), sha("c")],
    asked: [],
  });
});

describe("one name on two hosts", () => {
  it("a report without a host is about GitHub, as before", async () => {
    const w = await seedBoth();
    await w.follow("hub", w.onGithub);
    await w.follow("lab", w.onGitlab);
    expect(await report(w)).toEqual({ hub: "deploying" });
    expect(new Set(hosts.asked)).toEqual(new Set(["github"]));
  });

  it("a report with a host is about that host alone", async () => {
    const w = await seedBoth();
    await w.follow("hub", w.onGithub);
    await w.follow("lab", w.onGitlab);
    expect(await report(w, { host: "Git.Example.com" })).toEqual({ lab: "deploying" });
    expect(new Set(hosts.asked)).toEqual(new Set(["gitlab"]));
    expect(await report(w, { host: "github.com" })).toEqual({ hub: "deploying" });
    expect(await report(w, { host: "other.example.com" })).toBe("NOT_FOUND");
  });

  it("a GitLab repository is not found under its name alone", async () => {
    const w = await seedBoth();
    await w.follow("lab", w.onGitlab);
    expect(await report(w)).toBe("NOT_FOUND");
  });

  it("the commit has to be on the branch of the reported host", async () => {
    const w = await seedBoth();
    const lab = await w.follow("lab", w.onGitlab);
    hosts.github.push(sha("d"));
    expect(await report(w, { host: "git.example.com", commit: sha("d") })).toBe(
      "COMMIT_NOT_ON_BRANCH",
    );
    expect(await db.select().from(deployment).where(eq(deployment.resourceId, lab))).toEqual([]);
  });

  it("watch patterns, duplicates and older commits work the same", async () => {
    const w = await seedBoth();
    await w.follow("api", w.onGitlab, ["apps/api/**"]);
    await w.follow("web", w.onGitlab, ["apps/web/**"]);
    const host = "git.example.com";
    const expected = { api: "deploying", web: "unchanged" };
    expect(await report(w, { host, before: sha("b") })).toEqual(expected);
    expect(await report(w, { host, before: sha("b") })).toMatchObject({ api: "duplicate" });
    expect(await report(w, { host, commit: sha("b"), before: sha("a") })).toMatchObject({
      api: "outdated",
    });
  });
});

it("nested groups need the host that gives them a meaning", async () => {
  const w = await seedBoth("tools/app");
  await w.follow("lab", w.onGitlab);
  expect(await report(w, { host: "git.example.com" })).toEqual({ lab: "deploying" });
  expect(await report(w)).toBe("BAD_REQUEST");
});
