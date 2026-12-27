/**
 * A push reported by a CI job, for a control plane GitHub's webhook cannot
 * reach. Drives the real procedure, key checks included, against a migrated
 * database. GitHub is a stand-in that knows one repository's history; the
 * build queue records what it was given.
 */
import type { AnyProcedure } from "@orpc/server";
import type {
  EnvironmentId,
  GitRepoId,
  OrganizationId,
  ProjectId,
  ResourceId,
} from "@otterdeploy/shared/id";

import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { call, isProcedure, ORPCError } from "@orpc/server";
import { db } from "@otterdeploy/db";
import { gitRepo } from "@otterdeploy/db/schema/git";
import { deployment, serviceResource } from "@otterdeploy/db/schema/project";
import { Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Context } from "../../context";

const sha = (letter: string) => letter.repeat(40);

const github = vi.hoisted(() => ({
  /** Oldest first. The last one is the head of `main`. */
  main: new Array<string>(),
  files: new Array<string>(),
  down: false,
}));
const queue = vi.hoisted(() => ({
  jobs: new Array<{ sha: string; ids: string[] }>(),
  down: false,
}));

vi.mock("../github-app-repos", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github-app-repos")>()),
  fetchBranchHead: async (
    _installation: string | null,
    _owner: string,
    _repo: string,
    ref: string,
  ) => {
    if (github.down) throw new Error("GitHub is unreachable");
    const found = ref === "main" ? github.main.at(-1) : github.main.find((c) => c === ref);
    if (!found) throw new Error("no such ref");
    return { sha: found, message: `message of ${found[0]}`, authorName: "dev", authorAvatar: null };
  },
}));

vi.mock("../github-compare", () => ({
  compareCommits: async (input: { base: string; head: string }) => {
    if (github.down) return Result.err("GitHub is unreachable");
    const base = github.main.indexOf(input.base);
    const head = github.main.indexOf(input.head);
    if (base === -1 || head === -1) return Result.ok(null);
    const status = head > base ? "ahead" : head === base ? "identical" : "behind";
    return Result.ok({ status, files: github.files });
  },
}));

vi.mock("@otterdeploy/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@otterdeploy/jobs")>()),
  triggerDeploy: async (job: { sha: string; deploymentIds: string[] }) => {
    if (queue.down) throw new Error("queue is down");
    queue.jobs.push({ sha: job.sha, ids: job.deploymentIds });
  },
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
const { handlePush } = await import("../handle-push");

interface World {
  organizationId: OrganizationId;
  projectId: ProjectId;
  environmentId: EnvironmentId;
  gitRepoId: GitRepoId;
  repository: string;
  key: Context;
}

/** The key a CI job would hold: push reports only, for `projectIds`. */
function pushKey(organizationId: OrganizationId, projectIds: ProjectId[] | null): Context {
  const context = createKeyContext(organizationId, projectIds);
  if (!context.apiKey) throw new Error("no key in the context");
  const apiKey = { ...context.apiKey, permissions: { push: ["report"] } };
  return { ...context, apiKey, actor: apiKey };
}

async function follow(
  w: Pick<World, "projectId" | "environmentId" | "gitRepoId">,
  service: { name: string; branch?: string | null; watchPatterns?: string[] },
): Promise<ResourceId> {
  const { resourceId } = await seedService({
    projectId: w.projectId,
    environmentId: w.environmentId,
    name: service.name,
    tag: "x",
  });
  await db
    .update(serviceResource)
    .set({
      source: "git",
      gitRepoId: w.gitRepoId,
      branch: service.branch === undefined ? "main" : service.branch,
      buildConfig: { builder: "auto", watchPatterns: service.watchPatterns },
    })
    .where(eq(serviceResource.resourceId, resourceId));
  return resourceId;
}

async function seedWorld(): Promise<World> {
  const organizationId = await seedOrganization("push");
  const { projectId, mainEnvironmentId: environmentId } = await seedProject(organizationId);
  const repository = `acme-${uniq()}/app`;
  const gitRepoId = await seedGitRepo(organizationId, repository);
  return {
    organizationId,
    projectId,
    environmentId,
    gitRepoId,
    repository,
    key: pushKey(organizationId, [projectId]),
  };
}

const report = (
  w: World,
  commit: string,
  over: { branch?: string; before?: string; key?: Context; repository?: string } = {},
) =>
  call(
    appRouter.git.reportPush,
    {
      repository: over.repository ?? w.repository,
      branch: over.branch ?? "main",
      commit,
      before: over.before,
    },
    { context: over.key ?? w.key, path: ["git", "reportPush"] },
  );

const outcomes = async (reported: ReturnType<typeof report>) =>
  Object.fromEntries((await reported).services.map((s) => [s.service, s.outcome]));

const refusal = async (attempt: Promise<unknown>) => {
  const tried = await Result.tryPromise({ try: () => attempt, catch: (cause) => cause });
  if (tried.isOk()) return "accepted";
  return tried.error instanceof ORPCError ? String(tried.error.code) : String(tried.error);
};

const deploymentsOf = (resourceId: ResourceId) =>
  db
    .select({ sha: deployment.gitSha, status: deployment.status, reason: deployment.reason })
    .from(deployment)
    .where(eq(deployment.resourceId, resourceId))
    .orderBy(asc(deployment.createdAt));

const settle = (
  resourceId: ResourceId,
  commit: string,
  status: "running" | "failed" | "cancelled",
) =>
  db
    .update(deployment)
    .set({ status })
    .where(and(eq(deployment.resourceId, resourceId), eq(deployment.gitSha, commit)));

beforeEach(() => {
  Object.assign(github, { main: [sha("a"), sha("b"), sha("c")], files: [], down: false });
  Object.assign(queue, { jobs: [], down: false });
});

describe("a reported push", () => {
  it("builds the commit for every service that follows the branch, as the webhook does", async () => {
    const w = await seedWorld();
    const web = await follow(w, { name: "web" });
    const tracksDefault = await follow(w, { name: "worker", branch: null });
    const other = await follow(w, { name: "next", branch: "next" });

    expect(await outcomes(report(w, sha("c"), { branch: "refs/heads/main" }))).toEqual({
      web: "deploying",
      worker: "deploying",
    });
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0]).toMatchObject({ sha: sha("c") });
    expect(queue.jobs[0]?.ids).toHaveLength(2);
    expect(await deploymentsOf(other)).toEqual([]);

    const reported = await deploymentsOf(web);
    // The same rows the webhook writes for the same push.
    await settle(web, sha("c"), "failed");
    await settle(tracksDefault, sha("c"), "failed");
    const [repo] = await db.select().from(gitRepo).where(eq(gitRepo.id, w.gitRepoId));
    await handlePush(
      {
        ref: "refs/heads/main",
        after: sha("c"),
        repository: { id: 1, node_id: repo?.providerRepoId, full_name: w.repository, name: "app" },
      },
      "delivery",
    );
    expect((await deploymentsOf(web)).at(-1)).toEqual(reported[0]);
  });

  it("can be repeated: one push is one build", async () => {
    const w = await seedWorld();
    const web = await follow(w, { name: "web" });
    const together = await Promise.all([1, 2, 3].map(() => outcomes(report(w, sha("c")))));
    expect(together.map((o) => o.web).toSorted()).toEqual(["deploying", "duplicate", "duplicate"]);
    await settle(web, sha("c"), "running");
    expect(await outcomes(report(w, sha("c")))).toEqual({ web: "duplicate" });
    expect(queue.jobs).toHaveLength(1);
  });

  it("retries a failed build when the job is run again, but not one somebody cancelled", async () => {
    const w = await seedWorld();
    const web = await follow(w, { name: "web" });
    await report(w, sha("c"));
    await settle(web, sha("c"), "failed");
    expect(await outcomes(report(w, sha("c")))).toEqual({ web: "deploying" });
    await settle(web, sha("c"), "cancelled");
    expect(await outcomes(report(w, sha("c")))).toEqual({ web: "duplicate" });
  });

  it("does not take a service back to an older commit", async () => {
    const w = await seedWorld();
    const web = await follow(w, { name: "web" });
    await report(w, sha("c"));
    expect(await outcomes(report(w, sha("b")))).toEqual({ web: "outdated" });
    expect((await deploymentsOf(web)).map((d) => d.sha)).toEqual([sha("c")]);
  });

  it("builds the exact commit when the branch has moved on but nothing newer is deployed", async () => {
    const w = await seedWorld();
    await follow(w, { name: "web" });
    expect(await outcomes(report(w, sha("a")))).toEqual({ web: "deploying" });
    expect(await outcomes(report(w, sha("b")))).toEqual({ web: "deploying" });
    expect(queue.jobs.map((job) => job.sha)).toEqual([sha("a"), sha("b")]);
  });

  it("skips a service whose watched paths the push did not touch", async () => {
    const w = await seedWorld();
    await follow(w, { name: "web", watchPatterns: ["apps/web/**"] });
    await follow(w, { name: "api", watchPatterns: ["apps/api/**"] });
    github.files = ["apps/api/main.ts"];
    expect(await outcomes(report(w, sha("c"), { before: sha("b") }))).toEqual({
      web: "unchanged",
      api: "deploying",
    });
    // Unknown is not "nothing changed".
    expect(await outcomes(report(w, sha("c")))).toEqual({ web: "deploying", api: "duplicate" });
  });
});

describe("a report that is refused builds nothing", () => {
  it("when the commit is not on the branch", async () => {
    const w = await seedWorld();
    const web = await follow(w, { name: "web" });
    expect(await refusal(report(w, sha("f")))).toBe("COMMIT_NOT_ON_BRANCH");
    expect(await deploymentsOf(web)).toEqual([]);
  });

  it("when GitHub cannot be asked", async () => {
    const w = await seedWorld();
    const web = await follow(w, { name: "web" });
    github.down = true;
    expect(await refusal(report(w, sha("c")))).toBe("TRY_AGAIN");
    expect(await deploymentsOf(web)).toEqual([]);
  });

  it("when the queue is down, and works when reported again", async () => {
    const w = await seedWorld();
    const web = await follow(w, { name: "web" });
    queue.down = true;
    expect(await refusal(report(w, sha("c")))).toBe("TRY_AGAIN");
    expect((await deploymentsOf(web)).map((d) => d.status)).toEqual(["failed"]);
    queue.down = false;
    expect(await outcomes(report(w, sha("c")))).toEqual({ web: "deploying" });
  });

  it("for a short commit id", async () => {
    const w = await seedWorld();
    await follow(w, { name: "web" });
    expect(await refusal(report(w, "ccccccc"))).toBe("BAD_REQUEST");
  });
});

it("answers curl with the statuses a CI job acts on", async () => {
  const w = await seedWorld();
  await follow(w, { name: "web" });
  const handler = new OpenAPIHandler(appRouter);
  const post = async (commit: string) => {
    const handled = await handler.handle(
      new Request("http://localhost/api/reference/git/pushes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repository: w.repository, branch: "main", commit }),
      }),
      { prefix: "/api/reference", context: w.key },
    );
    return handled.matched ? handled.response : expect.fail("no such route");
  };
  const accepted = await post(sha("c"));
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({
    services: [{ service: "web", outcome: "deploying" }],
  });
  expect((await post(sha("f"))).status).toBe(422);
  github.down = true;
  // The one curl retries by itself.
  expect((await post(sha("c"))).status).toBe(503);
});

describe("a push-report key", () => {
  it("reaches only the projects it was made for, in its own organization", async () => {
    const w = await seedWorld();
    const web = await follow(w, { name: "web" });
    const sibling = await seedProject(w.organizationId);
    const inSibling = {
      ...w,
      projectId: sibling.projectId,
      environmentId: sibling.mainEnvironmentId,
    };
    const hidden = await follow(inSibling, { name: "hidden" });

    expect(await outcomes(report(w, sha("c")))).toEqual({ web: "deploying" });
    expect(await deploymentsOf(hidden)).toEqual([]);

    const stranger = await seedWorld();
    // The same public repository can be connected in two organizations.
    await db
      .update(gitRepo)
      .set({ installationId: null, isPrivate: false })
      .where(eq(gitRepo.id, w.gitRepoId));
    const theirs = await follow({ ...stranger, gitRepoId: w.gitRepoId }, { name: "theirs" });
    const over = { key: stranger.key, repository: w.repository };
    expect(await outcomes(report(w, sha("c"), over))).toEqual({ theirs: "deploying" });
    expect(await deploymentsOf(web)).toHaveLength(1);
    expect(await deploymentsOf(theirs)).toHaveLength(1);
  });

  it("learns nothing about a repository it does not deploy", async () => {
    const w = await seedWorld();
    await follow(w, { name: "web" });
    const other = await seedWorld();
    await follow(other, { name: "web" });
    const known = await refusal(report(w, sha("c"), { repository: other.repository }));
    expect(known).toBe("NOT_FOUND");
    expect(await refusal(report(w, sha("c"), { repository: "no/such" }))).toBe(known);
  });

  it("can call nothing else, reads included", async () => {
    const w = await seedWorld();
    const procedures = new Map<string, AnyProcedure>();
    (function walk(node: unknown, path: readonly string[]) {
      if (isProcedure(node)) return void procedures.set(path.join("."), node);
      if (node === null || typeof node !== "object") return;
      for (const [name, child] of Object.entries(node)) walk(child, [...path, name]);
    })(appRouter, []);
    expect(procedures.size).toBeGreaterThan(100);

    const reached: string[] = [];
    for (const [name, procedure] of procedures) {
      const path = name.split(".");
      const code = await refusal(call(procedure, {}, { context: w.key, path }));
      if (code !== "FORBIDDEN") reached.push(name);
    }
    expect(reached).toEqual(["git.reportPush"]);
  });
});
