/**
 * Against a migrated Postgres: the variables a stack's `build.args` resolve
 * against are the ones its deploy uses, and each secret one is known as such,
 * because its value would otherwise be printed in the build log.
 */
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@otterdeploy/auth", () => ({
  auth: { api: { hasPermission: async () => ({ success: true }) } },
}));

const { seedLegacyStack, seedTenantProject, stackVars } = await import("./stack-env-seed");
const { upsertProjectEnvVar } = await import("../../project/queries/project-env");
const { upsertStackEnvVar } = await import("../stack-env");
const { loadStackBuildVars } = await import("../build-vars");

describe("loadStackBuildVars", () => {
  it("layers the stack over its project, and follows the secret flag of the row that wins", async () => {
    const t = await seedTenantProject("build-vars");
    const stackResourceId = await seedLegacyStack(t, "services:\n  web:\n    build: .\n");
    const onProject = (key: string, value: string, isSecret: boolean) =>
      upsertProjectEnvVar({
        scope: { projectId: t.projectId, environmentId: t.mainEnvironmentId },
        key,
        value,
        isSecret,
      });
    const onStack = (key: string, value: string, isSecret: boolean, sealed = false) =>
      upsertStackEnvVar({ stackResourceId, key, value, isSecret, sealed });

    await onProject("SHARED_URL", "https://project.example.com", false);
    await onProject("SHARED_TOKEN", "project-token", true);
    await onProject("SECRET_THEN_PLAIN", "project-value", true);
    await onProject("PLAIN_THEN_SECRET", "project-value", false);
    await onProject("FROM_VAULT", "${{vault.nowhere.key}}", false);
    await onStack("SECRET_THEN_PLAIN", "stack-value", false);
    await onStack("PLAIN_THEN_SECRET", "stack-secret", true);
    await onStack("SEALED", "sealed-value", false, true);

    const { vars, secretKeys } = await loadStackBuildVars({
      organizationId: t.organizationId,
      projectId: t.projectId,
      environmentId: t.mainEnvironmentId,
      stackResourceId,
    });

    expect(vars).toEqual((await stackVars(t, stackResourceId)).vars);
    expect(vars).toMatchObject({
      SHARED_URL: "https://project.example.com",
      SECRET_THEN_PLAIN: "stack-value",
      SEALED: "sealed-value",
    });
    expect([...secretKeys].sort()).toEqual([
      "FROM_VAULT",
      "PLAIN_THEN_SECRET",
      "SEALED",
      "SHARED_TOKEN",
    ]);
  });
});
