import { db } from "@otterdeploy/db";
import { project } from "@otterdeploy/db/schema/project";
import { ID_PREFIX, zSlug } from "@otterdeploy/shared/id";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";

/**
 * `manifest.apply` answered SUCCESS with `appliedCount: 0` and nothing
 * skipped, right after a successful `manifest.save`: the apply read a copy of
 * the manifest from before the save, and an empty manifest applies nothing.
 * The manifest is the optimistic-locked document every save, diff and apply
 * starts from, so a read must return what the row holds now, even when the
 * write never went through this code.
 */
import type { Manifest } from "../../../stack/manifest";

import { seedOrganization, seedProject } from "../../../__tests__/postgres-seed";
import { loadManifest, saveManifest } from "../manifest";

describe("manifest reads", () => {
  it("apply's read sees the manifest that was just saved, never the empty one before it", async () => {
    const organizationId = await seedOrganization("fresh-manifest");
    const { projectId, slug } = await seedProject(organizationId);
    const scope = { projectId, organizationId };

    const before = await loadManifest(scope);
    expect(before.isOk() && before.value.manifest).toBeNull();

    // A write this process never hears about.
    const manifest = {
      project: zSlug(ID_PREFIX.project).parse(slug),
      services: { web: { source: "image", image: "traefik/whoami:v1.10" } },
      databases: {},
      composes: {},
    } satisfies Manifest;
    await db.execute(
      sql`update ${project} set manifest = (${JSON.stringify(manifest)}::text)::jsonb, manifest_version = manifest_version + 1 where ${eq(project.id, projectId)}`,
    );

    const after = await loadManifest(scope);
    if (after.isErr()) throw after.error;
    expect(after.value.manifest?.services.web).toBeDefined();
    expect(after.value.version).toBe((before.isOk() ? before.value.version : -1) + 1);

    // And the normal path: save, then read.
    const saved = await saveManifest(scope, {
      manifest: { ...manifest, services: {} },
      expectedVersion: after.value.version,
    });
    expect(saved.isOk()).toBe(true);
    const reread = await loadManifest(scope);
    expect(reread.isOk() && Object.keys(reread.value.manifest?.services ?? {})).toEqual([]);
  });
});
