/**
 * od-5j8.12: hostile-path coverage: a sealed project env var's real value
 * (plaintext OR ciphertext) must never reach an RPC response, on ANY read
 * path this handler layer exposes: list, the echo from a fresh upsert, and
 * bulk-replace. `../queries/project-env.ts` (the actual encrypt-on-write +
 * DB layer) is exercised directly in `service-env-sealed.test.ts`'s sibling
 * query-layer coverage; this file proves the masking contract in
 * `../env-var.ts` holds even if the query layer ever forgot to (defense in
 * depth: belt AND suspenders).
 */
import type { EnvironmentId, OrganizationId, ProjectId } from "@otterdeploy/shared/id";

import { idSchema } from "@otterdeploy/shared/id";
import { Result } from "better-result";
import { describe, expect, test, vi } from "vite-plus/test";

// env-var.ts pulls EVERYTHING (getProjectInOrg + the env-var CRUD) from the
// same "./queries" barrel: one mock covers the whole subject.
vi.mock("../queries", () => ({
  getProjectInOrg: vi.fn(),
  getEnvironmentById: vi.fn(),
  bulkReplaceProjectEnvVarsAt: vi.fn(),
  deleteProjectEnvVar: vi.fn(),
  listProjectEnvVars: vi.fn(),
  upsertProjectEnvVar: vi.fn(),
}));

import type { ProjectEnvVarRow } from "../queries";

import {
  bulkReplaceProjectEnvVarsForOrg,
  listProjectEnvVarsForOrg,
  upsertProjectEnvVarForOrg,
} from "../env-var";
import * as queries from "../queries";

const projectId: ProjectId = idSchema.project.parse("prj_test");
const environmentId: EnvironmentId = idSchema.environment.parse("env_test");
const organizationId: OrganizationId = idSchema.organization.parse("org_test");

/** Full project row fixture matching `getProjectInOrg`'s drizzle select shape. */
const projectRow: NonNullable<Awaited<ReturnType<typeof queries.getProjectInOrg>>> = {
  id: projectId,
  organizationId,
  name: "p",
  slug: "p",
  importedFrom: null,
  buildServerId: null,
  environmentId: null,
  stackFile: null,
  stackFileVersion: 0,
  lastAppliedFile: null,
  lastAppliedAt: null,
  manifest: null,
  manifestVersion: 0,
  memberCount: 0,
  lastAppliedManifest: null,
  lastManifestAppliedAt: null,
  customDomain: null,
  customDomainVerifiedAt: null,
  customDomainVerifyToken: null,
  nixpacksConfig: null,
  graphLayout: {},
  createdAt: new Date(),
  updatedAt: new Date(),
};

/** The environment row: this project's own (env-var.ts checks the binding). */
const environmentRow: NonNullable<Awaited<ReturnType<typeof queries.getEnvironmentById>>> = {
  id: environmentId,
  projectId,
  name: "production",
  slug: "production",
  protected: false,
  claimableByOrganizationId: null,
  appliedManifest: null,
  appliedManifestResolved: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function sealedRow(overrides: Partial<ProjectEnvVarRow> = {}): ProjectEnvVarRow {
  return {
    id: idSchema.projectEnvVar.parse("penv_1"),
    projectId,
    environmentId,
    key: "API_SECRET",
    // Whatever the query layer stored. A real hostile test doesn't get to
    // assume it's ciphertext; it must be masked regardless of content.
    value: "v2:env-vars:1:AAAA:BBBB",
    isSecret: true,
    sealed: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("sealed project env vars never leak through env-var.ts's read paths", () => {
  test('list masks a sealed row\'s value to ""', async () => {
    vi.mocked(queries.getProjectInOrg).mockResolvedValue(projectRow);
    vi.mocked(queries.getEnvironmentById).mockResolvedValue(environmentRow);
    vi.mocked(queries.listProjectEnvVars).mockResolvedValue([sealedRow()]);

    const result = await listProjectEnvVarsForOrg({ projectId, environmentId, organizationId });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toHaveLength(1);
    expect(result.value[0]?.value).toBe("");
    expect(result.value[0]?.sealed).toBe(true);
  });

  test("list leaves a NON-sealed row's value untouched (masking is scoped)", async () => {
    vi.mocked(queries.getProjectInOrg).mockResolvedValue(projectRow);
    vi.mocked(queries.getEnvironmentById).mockResolvedValue(environmentRow);
    vi.mocked(queries.listProjectEnvVars).mockResolvedValue([
      sealedRow({ key: "PLAIN", value: "hello", sealed: false }),
    ]);

    const result = await listProjectEnvVarsForOrg({ projectId, environmentId, organizationId });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value[0]?.value).toBe("hello");
  });

  test("upsert's own response masks the row when the final state is sealed", async () => {
    vi.mocked(queries.getProjectInOrg).mockResolvedValue(projectRow);
    vi.mocked(queries.getEnvironmentById).mockResolvedValue(environmentRow);
    // The query layer is the one that actually encrypts; simulate its
    // contract (returns the sealed row with `value` = ciphertext) and prove
    // the handler still refuses to echo it back, even on the write that
    // just set it. A "set" response is not a "reveal" oracle.
    vi.mocked(queries.upsertProjectEnvVar).mockResolvedValue(
      sealedRow({ value: "v2:env-vars:1:CCCC:DDDD" }),
    );

    const result = await upsertProjectEnvVarForOrg({
      projectId,
      environmentId,
      organizationId,
      key: "API_SECRET",
      value: "the-plaintext-i-just-sent",
      sealed: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.value).toBe("");
  });

  test("bulk-replace masks every sealed row in the returned set", async () => {
    vi.mocked(queries.getProjectInOrg).mockResolvedValue(projectRow);
    vi.mocked(queries.getEnvironmentById).mockResolvedValue(environmentRow);
    vi.mocked(queries.bulkReplaceProjectEnvVarsAt).mockResolvedValue(
      Result.ok([
        sealedRow({ key: "SEALED_ONE", sealed: true }),
        sealedRow({ key: "PLAIN_ONE", value: "visible", sealed: false }),
      ]),
    );

    const result = await bulkReplaceProjectEnvVarsForOrg({
      projectId,
      environmentId,
      organizationId,
      vars: [{ key: "PLAIN_ONE", value: "visible" }],
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    const byKey = Object.fromEntries(result.value.map((r) => [r.key, r.value]));
    expect(byKey.SEALED_ONE).toBe("");
    expect(byKey.PLAIN_ONE).toBe("visible");
  });
});

describe("env-var writes are scoped to the project's own environment", () => {
  const otherProjectId: ProjectId = idSchema.project.parse("prj_other");

  test("an environment of another project is refused as not found, and nothing is written", async () => {
    vi.mocked(queries.getProjectInOrg).mockResolvedValue(projectRow);
    vi.mocked(queries.getEnvironmentById).mockResolvedValue({
      ...environmentRow,
      projectId: otherProjectId,
    });
    vi.mocked(queries.upsertProjectEnvVar).mockClear();
    vi.mocked(queries.bulkReplaceProjectEnvVarsAt).mockClear();

    const upserted = await upsertProjectEnvVarForOrg({
      projectId,
      environmentId,
      organizationId,
      key: "K",
      value: "v",
    });
    const replaced = await bulkReplaceProjectEnvVarsForOrg({
      projectId,
      environmentId,
      organizationId,
      vars: [{ key: "K", value: "v" }],
    });

    expect(upserted.isErr() && upserted.error._tag).toBe("EnvironmentNotFoundError");
    expect(replaced.isErr() && replaced.error._tag).toBe("EnvironmentNotFoundError");
    expect(queries.upsertProjectEnvVar).not.toHaveBeenCalled();
    expect(queries.bulkReplaceProjectEnvVarsAt).not.toHaveBeenCalled();
  });

  test("a missing environment gets the same answer as another project's", async () => {
    vi.mocked(queries.getProjectInOrg).mockResolvedValue(projectRow);
    vi.mocked(queries.getEnvironmentById).mockResolvedValue(undefined);

    const listed = await listProjectEnvVarsForOrg({ projectId, environmentId, organizationId });

    expect(listed.isErr() && listed.error._tag).toBe("EnvironmentNotFoundError");
  });
});
