/**
 * Against a migrated Postgres: a compose file sent as JSON is STORED as
 * readable YAML, on every way in (create, updateContent, manifest save), with
 * the same parsed meaning; a file someone wrote by hand is stored as it came.
 */
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";

import { createKeyContext } from "../../../__tests__/postgres-actors";
import { uniq } from "../../../__tests__/postgres-seed";
import { manifestSchema } from "../../../stack/manifest";
import { loadManifest, saveManifest } from "../../project/manifest";
import { getProjectInOrg } from "../../project/queries";
import { createComposeResource } from "../create";
import { composeRouter } from "../index";
import { getComposeRecordInOrg } from "../queries";
import { log, type Seeded, seedTenantProject } from "./stack-env-seed";

const SCRIPT = `set -eu\necho "$\${HOME}: \${GREETING:-hi}"\n\nexec sleep 1\n`;
const STACK = {
  services: {
    web: {
      ports: ["8080:80"],
      environment: { DEBUG: "true", RELEASE: "1.10" },
      entrypoint: ["/bin/sh", "-c", SCRIPT],
      image: "nginx:1.27",
    },
  },
};
const JSON_STACK = JSON.stringify(STACK);
const HAND_WRITTEN = "# mine\nservices:\n    web:\n        image: 'nginx:1.27'\n";

const read = (text: string | null | undefined): unknown => parse(text ?? "");

/** A caller allowed to change services, which a plain member is not. */
function editorOf(t: Seeded) {
  const context = createKeyContext(t.organizationId, null);
  if (context.apiKey) context.apiKey.permissions = { service: ["update"] };
  return { context };
}

async function createStack(
  t: Seeded,
  source: { composeContent: string } | { files: Array<{ path: string; content: string }> },
) {
  const created = await createComposeResource({
    organizationId: t.organizationId,
    log: log(),
    input: {
      projectId: t.projectId,
      name: `web-${uniq()}`,
      source: "inline",
      variables: [],
      exposed: [],
      deploy: false,
      ...source,
    },
  });
  if (created.isErr()) throw new Error(JSON.stringify(created.error));
  return { projectId: t.projectId, resourceId: created.value.resourceId };
}

describe("a compose file sent as JSON is stored as readable YAML", () => {
  it("on create, with the same meaning", async () => {
    const t = await seedTenantProject("readable-create");
    const ref = await createStack(t, { composeContent: JSON_STACK });
    const stored = await getComposeRecordInOrg(t.organizationId, ref);
    expect(stored?.compose.composeContent).toMatch(/^services:\n {2}web:\n {4}image: /);
    expect(read(stored?.compose.composeContent)).toEqual(STACK);
  });

  it("on create from a file tree, without touching the files beside it", async () => {
    const t = await seedTenantProject("readable-tree");
    const config = '{"listen":80}';
    const ref = await createStack(t, {
      files: [
        { path: "compose.yml", content: JSON_STACK },
        { path: "config.json", content: config },
      ],
    });
    const detail = await call(composeRouter.get, ref, { context: t.member });
    expect(detail.composePath).toBe("compose.yml");
    expect(detail.files[0]?.content).toBe(detail.composeContent);
    expect(read(detail.composeContent)).toEqual(STACK);
    expect(detail.files[1]).toEqual({ path: "config.json", content: config });
  });

  it("on updateContent, and a hand-written file is stored as it was sent", async () => {
    const t = await seedTenantProject("readable-update");
    const ref = await createStack(t, { composeContent: HAND_WRITTEN });
    const before = await call(composeRouter.get, ref, editorOf(t));
    expect(before.composeContent).toBe(HAND_WRITTEN);

    const updated = await call(
      composeRouter.updateContent,
      { ...ref, composeContent: JSON_STACK },
      editorOf(t),
    );
    expect(updated.composeContent).toContain("\n      - |\n");
    expect(read(updated.composeContent)).toEqual(STACK);
  });

  it("on a manifest save, single-file and file-tree stacks alike", async () => {
    const t = await seedTenantProject("readable-manifest");
    const scope = { projectId: t.projectId, organizationId: t.organizationId };
    const project = await getProjectInOrg(scope);
    const before = await loadManifest(scope);
    if (!project || before.isErr()) throw new Error("no project to save a manifest for");
    const manifest = manifestSchema.parse({
      version: 1,
      project: project.slug,
      composes: {
        single: { source: "inline", content: JSON_STACK },
        tree: {
          source: "inline",
          content: JSON_STACK,
          files: [
            { path: "compose.yml", content: JSON_STACK },
            { path: "app.json", content: "{}", interpolate: true },
          ],
        },
        mine: { source: "inline", content: HAND_WRITTEN },
      },
    });
    const saved = await saveManifest(scope, { manifest, expectedVersion: before.value.version });
    expect(saved.isOk()).toBe(true);

    const composes = (await loadManifest(scope)).unwrap().manifest?.composes;
    const { single, tree, mine } = composes ?? {};
    if (single?.source !== "inline" || tree?.source !== "inline") throw new Error("stack lost");
    expect(single.content).toMatch(/^services:\n/);
    expect(read(single.content)).toEqual(STACK);
    expect(tree.files?.[0]?.content).toBe(single.content);
    expect(tree.files?.[1]).toEqual({ path: "app.json", content: "{}", interpolate: true });
    expect(mine).toMatchObject({ content: HAND_WRITTEN });
  });
});

describe("updateContent and the files beside the compose file", () => {
  it("replaces the files it is given, keeps the rest, and refuses an unknown one", async () => {
    const t = await seedTenantProject("readable-files");
    const ref = await createStack(t, {
      files: [
        { path: "compose.yml", content: HAND_WRITTEN },
        { path: "init.sh", content: "echo old\n" },
        { path: ".env", content: "A=1\n" },
      ],
    });
    const updated = await call(
      composeRouter.updateContent,
      {
        ...ref,
        composeContent: HAND_WRITTEN,
        files: [{ path: "init.sh", content: "echo new\n" }],
      },
      editorOf(t),
    );
    expect(updated.files).toEqual([
      { path: "compose.yml", content: HAND_WRITTEN },
      { path: "init.sh", content: "echo new\n" },
      { path: ".env", content: "A=1\n" },
    ]);
    await expect(
      call(
        composeRouter.updateContent,
        { ...ref, composeContent: HAND_WRITTEN, files: [{ path: "nope", content: "" }] },
        editorOf(t),
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
