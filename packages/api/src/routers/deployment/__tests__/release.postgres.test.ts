/** Hook records on a real Postgres: who may run hooks, when, and what blocks a service. */
import type { DeploymentId, OrganizationId, ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deployment, deploymentRelease } from "@otterdeploy/db/schema/project";
import { Result } from "better-result";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { seedOrganization, seedProject, seedService } from "../../../__tests__/postgres-seed";
import { confirmRecovery, type Containers } from "../release-recovery";
import { claimRelease, closeRelease, loadReleases, updateRelease } from "../release-state";

let org: OrganizationId;
let projectId: ProjectId;
let web: ResourceId;
let worker: ResourceId;

async function deploy(resourceId: ResourceId): Promise<DeploymentId> {
  const [row] = await db
    .insert(deployment)
    .values({ resourceId, image: "app:1", reason: "git-push", status: "building" })
    .returning({ id: deployment.id });
  if (!row) throw new Error("no deployment");
  return row.id;
}
const settle = (id: DeploymentId, status: "failed" | "running") =>
  db.update(deployment).set({ status }).where(eq(deployment.id, id));
const step = (
  status: "running" | "succeeded" | "failed",
  phase: "pre-deploy" | "post-deploy" = "pre-deploy",
  index = 0,
) => ({
  phase,
  index,
  commandDigest: "a".repeat(64),
  status,
  exitCode: status === "running" ? null : status === "failed" ? 1 : 0,
});
const claimed = async (id: DeploymentId, hasHooks = true) =>
  (await claimRelease(id, hasHooks)).unwrap();
const refusal = async (id: DeploymentId, hasHooks = true) => {
  const r = await claimRelease(id, hasHooks);
  return r.isErr() ? r.error.message : null;
};
const releaseOf = async (id: DeploymentId) => (await loadReleases([id])).get(id);

/** A deployment whose migration failed, all the way to its end. */
async function failedMigration(resourceId: ResourceId): Promise<DeploymentId> {
  const id = await deploy(resourceId);
  await claimed(id);
  await updateRelease(id, { state: "pre-deploy", step: step("running") });
  await updateRelease(id, { step: step("failed") });
  await closeRelease(id);
  await settle(id, "failed");
  return id;
}

const container = (id: DeploymentId, State: string) => ({
  Id: `c-${id}`,
  State,
  Labels: { "otterdeploy.deployment.id": id, "otterdeploy.hook": "pre-deploy" },
});
function dockerWith(states: ReturnType<typeof container>[]) {
  const remove = vi.fn(async () => Result.ok(undefined));
  const containers: Containers = {
    list: async () => Result.ok(states),
    getContainer: () => ({ remove }),
  };
  return { containers, remove };
}
const confirm = (id: DeploymentId, docker = dockerWith([]), organizationId = org) =>
  confirmRecovery(
    {
      projectId,
      deploymentId: id,
      organizationId,
      note: "Checked the ledger, dropped the column.",
      actor: "ada@acme.com",
    },
    docker.containers,
  );

beforeEach(async () => {
  org = await seedOrganization("release");
  const seeded = await seedProject(org);
  projectId = seeded.projectId;
  const environmentId = seeded.mainEnvironmentId;
  web = (await seedService({ projectId, environmentId, name: "web" })).resourceId;
  worker = (await seedService({ projectId, environmentId, name: "worker" })).resourceId;
});

describe("taking a turn", () => {
  it("lets services without hooks deploy side by side", async () => {
    const [a, b] = [await deploy(web), await deploy(worker)];
    expect(await claimed(a, false)).toBe("not-needed");
    expect(await claimed(b, false)).toBe("not-needed");
    expect(await releaseOf(a)).toBeUndefined();
  });

  it("runs one service's hooks at a time; the other waits, then goes", async () => {
    const [a, b] = [await deploy(web), await deploy(worker)];
    const both = await Promise.all([claimed(a), claimed(b)]);
    expect(both.toSorted()).toEqual(["claimed", "wait"]);
    const [first, second] = both[0] === "claimed" ? [a, b] : [b, a];
    // Rolling out is not running hooks: nothing to wait for any more.
    await updateRelease(first, { state: "deploying" });
    expect(await claimed(second)).toBe("claimed");
  });

  it("does not wait for a service whose builder died", async () => {
    const dead = await deploy(web);
    await claimed(dead);
    await updateRelease(dead, { state: "pre-deploy", step: step("running") });
    await settle(dead, "failed");
    expect(await claimed(await deploy(worker))).toBe("claimed");
    expect(await releaseOf(dead)).toMatchObject({
      state: "requires-attention",
      steps: [{ status: "unknown" }],
    });
  });

  it("never runs a deployment's hooks twice, nor those of a stopped one", async () => {
    const id = await deploy(web);
    await claimed(id);
    expect(await refusal(id)).toMatch(/never run twice/);
    const stopped = await deploy(worker);
    await settle(stopped, "failed");
    expect(await refusal(stopped)).toMatch(/stopped/);
  });
});

describe("what a failure holds back", () => {
  it("holds that service, hooks or not, and no other", async () => {
    const failed = await failedMigration(web);
    expect(await refusal(await deploy(web))).toContain(failed);
    expect(await refusal(await deploy(web), false)).toContain(failed);
    expect(await claimed(await deploy(worker))).toBe("claimed");
  });

  it("holds nothing when every command that ran succeeded and the rollout failed", async () => {
    const id = await deploy(web);
    await claimed(id);
    await updateRelease(id, { state: "pre-deploy", step: step("running") });
    await updateRelease(id, { step: step("succeeded") });
    await updateRelease(id, { state: "deploying" });
    expect(await closeRelease(id)).toBe("complete");
    await settle(id, "failed");
    expect(await claimed(await deploy(web))).toBe("claimed");
  });

  it("holds the service after a failed post-deploy hook, while the app stays live", async () => {
    const id = await deploy(web);
    await claimed(id);
    await updateRelease(id, { state: "deploying" });
    await settle(id, "running");
    await updateRelease(id, { state: "post-deploy", step: step("running", "post-deploy") });
    await updateRelease(id, { step: step("failed", "post-deploy") });
    expect(await closeRelease(id)).toBe("requires-attention");
    expect((await releaseOf(id))?.failedPhase).toBe("post-deploy");
    expect(await refusal(await deploy(web))).toContain(id);
  });
});

describe("recording steps", () => {
  it("refuses a repeat, a skip, and moving on past a command that did not succeed", async () => {
    const id = await deploy(web);
    await claimed(id);
    await expect(updateRelease(id, { step: step("running", "pre-deploy", 1) })).rejects.toThrow(
      /out of order/,
    );
    await updateRelease(id, { step: step("running") });
    await expect(updateRelease(id, { step: step("running") })).rejects.toThrow(/twice/);
    await expect(updateRelease(id, { state: "deploying" })).rejects.toThrow(/not succeeded/);
  });
});

describe("confirming a repair", () => {
  it("lets the service deploy again, keeps who and why, and clears the container", async () => {
    const id = await failedMigration(web);
    const docker = dockerWith([container(id, "exited")]);
    expect((await confirm(id, docker)).isOk()).toBe(true);
    expect(docker.remove).toHaveBeenCalledTimes(1);
    expect((await releaseOf(id))?.acknowledged).toMatchObject({
      by: "ada@acme.com",
      note: "Checked the ledger, dropped the column.",
    });
    expect(await claimed(await deploy(web))).toBe("claimed");
    expect((await confirm(id)).isErr()).toBe(true);
  });

  it("is refused while a hook container is still running", async () => {
    const id = await failedMigration(web);
    const refused = await confirm(id, dockerWith([container(id, "running")]));
    expect(refused.isErr() && refused.error.message).toMatch(/still running/);
    expect(await refusal(await deploy(web))).toContain(id);
  });

  it("cannot be done from another organization", async () => {
    const id = await failedMigration(web);
    const other = await seedOrganization("release-other");
    const refused = await confirm(id, dockerWith([]), other);
    expect(refused.isErr() && refused.error._tag).toBe("ReleaseNotFoundError");
  });
});

it("goes away with its project", async () => {
  const id = await failedMigration(web);
  await db.execute(sql`delete from deployment where id = ${id}`);
  const left = await db
    .select()
    .from(deploymentRelease)
    .where(eq(deploymentRelease.deploymentId, id));
  expect(left).toEqual([]);
});
