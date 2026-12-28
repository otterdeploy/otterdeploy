/**
 * Against a migrated Postgres: renaming a server. Manifests refer to a server
 * by its name, so the name could not be changed at all without breaking the
 * next apply.
 */
import type { OrganizationId, ServerId } from "@otterdeploy/shared/id";
import type { JsonObject } from "@otterdeploy/shared/json";

import { db } from "@otterdeploy/db";
import { environment, project, resource } from "@otterdeploy/db/schema/project";
import { server } from "@otterdeploy/db/schema/server";
import { idSchema } from "@otterdeploy/shared/id";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";

import { seedOrganization, seedProject, seedService, uniq } from "../../../__tests__/postgres-seed";
import { bootstrapLocalhostIfMissing } from "../queries";
import { renameServer } from "../rename";

async function seedServer(
  organizationId: OrganizationId,
  name: string,
  hostname: string | null = null,
): Promise<ServerId> {
  const [row] = await db
    .insert(server)
    .values({ organizationId, name, hostname, host: `h-${uniq()}`, cpuTotal: 1, memTotalGb: 1 })
    .returning({ id: server.id });
  if (!row) throw new Error("server insert returned no row");
  return row.id;
}

const placedOn = (name: string): JsonObject => ({
  services: { api: { source: "image", image: "api:1", server: name } },
});

/** A project whose four documents all place `api` on the server `name`. */
async function projectOn(organizationId: OrganizationId, name: string) {
  const seeded = await seedProject(organizationId);
  await db
    .update(project)
    .set({ manifest: placedOn(name), lastAppliedManifest: placedOn(name), manifestVersion: 7 })
    .where(eq(project.id, seeded.projectId));
  await db
    .update(environment)
    .set({ appliedManifest: placedOn(name), appliedManifestResolved: placedOn(name) })
    .where(eq(environment.id, seeded.mainEnvironmentId));
  return seeded;
}

async function documentsOf(seeded: Awaited<ReturnType<typeof projectOn>>) {
  const [row] = await db.select().from(project).where(eq(project.id, seeded.projectId));
  const [env] = await db
    .select()
    .from(environment)
    .where(eq(environment.id, seeded.mainEnvironmentId));
  return {
    version: row?.manifestVersion,
    documents: [
      row?.manifest,
      row?.lastAppliedManifest,
      env?.appliedManifest,
      env?.appliedManifestResolved,
    ],
  };
}

const four = (name: string) => Array.from({ length: 4 }, () => placedOn(name));

describe("renameServer", () => {
  it("changes every stored manifest with it, and moves nothing", async () => {
    const organizationId = await seedOrganization("rename");
    const id = await seedServer(organizationId, "old", "host-1");
    const placed = await projectOn(organizationId, "old");
    const elsewhere = await projectOn(organizationId, "other");
    const foreign = await projectOn(await seedOrganization("foreign"), "old");
    const { resourceId } = await seedService({
      projectId: placed.projectId,
      environmentId: placed.mainEnvironmentId,
      name: "api",
    });
    await db.update(resource).set({ placementServerId: id }).where(eq(resource.id, resourceId));

    const renamed = (await renameServer({ id, name: " new ", organizationId })).unwrap();
    expect(renamed.server).toMatchObject({ id, name: "new", hostname: "host-1" });
    expect(renamed.projects).toEqual([placed.slug]);
    // The version moved, so an editor holding the old text cannot save it.
    expect(await documentsOf(placed)).toEqual({ version: 8, documents: four("new") });
    expect(await documentsOf(elsewhere)).toEqual({ version: 7, documents: four("other") });
    expect(await documentsOf(foreign)).toEqual({ version: 7, documents: four("old") });
    const [row] = await db.select().from(resource).where(eq(resource.id, resourceId));
    expect(row?.placementServerId).toBe(id);
  });

  it("keeps the old name as the hostname a node was found by", async () => {
    const organizationId = await seedOrganization("rename");
    const id = await seedServer(organizationId, "node-7");
    const renamed = (await renameServer({ id, name: "database box", organizationId })).unwrap();
    expect(renamed.server).toMatchObject({ name: "database box", hostname: "node-7" });
  });

  it("refuses another server's name or hostname, and changes nothing then", async () => {
    const organizationId = await seedOrganization("rename");
    const id = await seedServer(organizationId, "old");
    await seedServer(organizationId, "taken", "taken-host");
    const placed = await projectOn(organizationId, "old");
    for (const name of ["taken", "taken-host"]) {
      const refused = await renameServer({ id, name, organizationId });
      expect(refused.isErr() && refused.error._tag).toBe("ServerNameTakenError");
    }
    expect(await documentsOf(placed)).toEqual({ version: 7, documents: four("old") });
  });

  it("leaves manifests to the server they mean when two share a name", async () => {
    const organizationId = await seedOrganization("rename");
    const ids = [
      await seedServer(organizationId, "twin", "a"),
      await seedServer(organizationId, "twin", "b"),
    ].toSorted();
    const placed = await projectOn(organizationId, "twin");
    const [meant, other] = ids;
    if (!meant || !other) throw new Error("two servers were seeded");
    (await renameServer({ id: other, name: "second", organizationId })).unwrap();
    expect((await documentsOf(placed)).documents).toEqual(four("twin"));
    (await renameServer({ id: meant, name: "first", organizationId })).unwrap();
    expect((await documentsOf(placed)).documents).toEqual(four("first"));
  });

  it("does not know another organization's server", async () => {
    const id = await seedServer(await seedOrganization("owner"), "old");
    const organizationId = await seedOrganization("stranger");
    const refused = await renameServer({ id, name: "mine", organizationId });
    expect(refused.isErr() && refused.error._tag).toBe("ServerNotFoundError");
    const missing = await renameServer({
      id: idSchema.server.parse("srv_missing"),
      name: "x",
      organizationId,
    });
    expect(missing.isErr()).toBe(true);
  });

  it("a renamed control plane keeps its name when the servers are listed", async () => {
    const organizationId = await seedOrganization("rename");
    await bootstrapLocalhostIfMissing(organizationId);
    const [row] = await db.select().from(server).where(eq(server.organizationId, organizationId));
    if (!row) throw new Error("no control plane row");
    (await renameServer({ id: row.id, name: "main", organizationId })).unwrap();
    await bootstrapLocalhostIfMissing(organizationId);
    // Also when the machine's hostname has changed since.
    await db.update(server).set({ hostname: "before" }).where(eq(server.id, row.id));
    await bootstrapLocalhostIfMissing(organizationId);
    const [after] = await db.select().from(server).where(eq(server.id, row.id));
    expect(after?.name).toBe("main");
  });
});
