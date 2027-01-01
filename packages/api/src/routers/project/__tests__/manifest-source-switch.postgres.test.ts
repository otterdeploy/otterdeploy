/**
 * Moving a live service from GitHub to GitLab and back, through the manifest:
 * planned against the real state, applied with the real phase. The service is
 * the same one afterwards, with everything it had, and nothing rolled or built.
 */
import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider, gitRepo } from "@otterdeploy/db/schema/git";
import {
  deployment,
  resource,
  serviceEnvVar,
  servicePort,
  serviceResource,
} from "@otterdeploy/db/schema/project";
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ApplyContext } from "../manifest-apply-phases";

const started = vi.hoisted(() => ({ rollouts: 0, builds: 0 }));
vi.mock("../../service/rollout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../service/rollout")>()),
  startRollout: async () => {
    started.rollouts++;
    throw new Error("a rollout was started");
  },
}));
vi.mock("../../service/redeploy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../service/redeploy")>()),
  redeployDependents: async () => {
    started.rollouts++;
    throw new Error("dependents were rolled");
  },
}));
vi.mock("@otterdeploy/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@otterdeploy/jobs")>()),
  triggerDeploy: async () => {
    started.builds++;
  },
}));
vi.mock("../../../runtime", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../runtime")>();
  return {
    ...real,
    // Nothing is deployed in this test; reading the service back asks anyway.
    runtime: () => ({
      ...real.runtime(),
      inspect: async () => ({ status: "running", health: "healthy", tasks: [] }),
    }),
  };
});

const { seedGitRepo, seedOrganization, seedProject, uniq } =
  await import("../../../__tests__/postgres-seed");
const { silentLog: log } = await import("../../../__tests__/silent-log");
const { diffManifest } = await import("../../../stack/manifest/diff");
const { manifestSchema } = await import("../../../stack/manifest/schema");
const { createServiceRecord } = await import("../../service/queries/service");
const { runServiceUpdates } = await import("../manifest-apply-phases-services");
const { loadCurrentState } = await import("../manifest-state");

async function seed() {
  const organizationId = await seedOrganization("switch");
  const project = await seedProject(organizationId);
  const name = `acme-${uniq()}/app`;
  const onGithub = await seedGitRepo(organizationId, name);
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
      fullName: name,
      cloneUrl: `https://git.example.com/${name}.git`,
    })
    .returning();

  const { resource: service } = await createServiceRecord({
    projectId: project.projectId,
    environmentId: project.mainEnvironmentId,
    name: "api",
    image: "registry.example.com/acme/api:abc",
    imageRepository: "registry.example.com/acme/api",
    source: "git",
    gitRepoId: onGithub,
    branch: "main",
    internalHostname: `api-${uniq()}`,
    serviceName: `od-api-${uniq()}`,
    networkName: `net-${uniq()}`,
    ports: [{ containerPort: 3000, protocol: "tcp", appProtocol: "http", isPrimary: true }],
  });
  await db
    .insert(serviceEnvVar)
    .values({ serviceResourceId: service.id, key: "MODE", value: "live" });
  await db.insert(deployment).values({
    resourceId: service.id,
    image: "registry.example.com/acme/api:abc",
    reason: "git-push",
    status: "running",
    gitSha: "a".repeat(40),
  });
  return { organizationId, project, service, name, onGithub, onGitlab: onGitlab?.id };
}

type World = Awaited<ReturnType<typeof seed>>;

/** Everything about the service a switch must not change. */
async function everythingElse({ service }: World) {
  const id = service.id;
  const [row] = await db.select().from(serviceResource).where(eq(serviceResource.resourceId, id));
  const { gitRepoId: _repo, updatedAt: _touched, ...kept } = row ?? expect.fail("service is gone");
  return {
    kept,
    resource: await db
      .select({ id: resource.id, name: resource.name, status: resource.status })
      .from(resource)
      .where(eq(resource.id, id)),
    env: await db.select().from(serviceEnvVar).where(eq(serviceEnvVar.serviceResourceId, id)),
    ports: await db.select().from(servicePort).where(eq(servicePort.serviceResourceId, id)),
    deployments: await db
      .select()
      .from(deployment)
      .where(eq(deployment.resourceId, id))
      .orderBy(asc(deployment.createdAt)),
  };
}

const boundTo = async ({ service }: World) => {
  const [row] = await db
    .select({ gitRepoId: serviceResource.gitRepoId })
    .from(serviceResource)
    .where(eq(serviceResource.resourceId, service.id));
  return row?.gitRepoId;
};

/** Plan and apply the service's manifest entry with this `repo`. */
async function apply(w: World, repo: string) {
  const { projectId, mainEnvironmentId: environmentId, slug } = w.project;
  const scope = { environmentId, isMain: true };
  const manifest = manifestSchema.parse({
    project: slug,
    services: { api: { source: "git", repo, branch: "main" } },
  });
  const current = await loadCurrentState(projectId, scope);
  const changes = diffManifest(manifest, current).filter((change) => change.kind !== "no-op");
  const ctx: ApplyContext = {
    projectId,
    environmentId,
    scope,
    organizationId: w.organizationId,
    manifest,
    current,
    sourceUploads: new Set(),
    actorUserId: null,
    log,
  };
  const done = await runServiceUpdates(ctx, changes, { databases: new Map(), services: new Map() });
  return { changes, done };
}

beforeEach(() => void Object.assign(started, { rollouts: 0, builds: 0 }));

describe("a service that moves to another host", () => {
  it("is updated in place, there and back, without a rollout or a build", async () => {
    const w = await seed();
    const before = await everythingElse(w);

    const there = await apply(w, `git.example.com/${w.name}`);
    // One update. Not the delete and create that a change of source kind is.
    expect(there.changes).toEqual([
      {
        kind: "update",
        resource: "service",
        name: "api",
        details: { fields: { repo: { from: w.name, to: `git.example.com/${w.name}` } } },
      },
    ]);
    expect(there.done).toMatchObject({ applied: 1, skipped: [], rollouts: [] });
    expect(await boundTo(w)).toBe(w.onGitlab);
    expect(await everythingElse(w)).toEqual(before);

    // Applied, it is no longer pending.
    expect((await apply(w, `git.example.com/${w.name}`)).changes).toEqual([]);

    const back = await apply(w, w.name);
    expect(back.changes.map((change) => change.kind)).toEqual(["update"]);
    expect(await boundTo(w)).toBe(w.onGithub);
    expect(await everythingElse(w)).toEqual(before);
    expect(started).toEqual({ rollouts: 0, builds: 0 });
  });

  it("keeps its binding when the other repository is not connected", async () => {
    const w = await seed();
    const { done } = await apply(w, "git.example.com/acme/typo");
    expect(done.applied).toBe(0);
    expect(done.skipped.map((skip) => skip.message).join()).toContain("not connected");
    expect(await boundTo(w)).toBe(w.onGithub);
  });
});
