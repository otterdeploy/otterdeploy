/**
 * What a compose stack's `build.args` resolve against.
 *
 * The same bag a deploy interpolates the rest of the file with (./deploy.ts):
 * the stack's own variables over the project's, vault values fetched. The
 * build worker loads it before it builds, so one `${VAR}` means one value in
 * `build.args`, `image` and `environment` alike.
 *
 * It also says which of those values are secret. A build arg goes onto a
 * command line that the build log prints, so the builder has to know.
 */
import type { EnvironmentId, OrganizationId, ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { listSecretProjectEnvKeys } from "../project/queries/project-env";
import { listStackEnvVars, loadStackInterpolationVars } from "./stack-env";
import { resolveVaultInProjectVars } from "./vault-project-vars";

export interface StackBuildVars {
  vars: Record<string, string>;
  /** Keys of `vars` whose value must not be shown. */
  secretKeys: ReadonlySet<string>;
}

export async function loadStackBuildVars(input: {
  organizationId: OrganizationId;
  projectId: ProjectId;
  /** The stack's environment (a NULL stamp is main's, resolved by the caller). */
  environmentId: EnvironmentId | null;
  stackResourceId: ResourceId;
}): Promise<StackBuildVars> {
  const { projectId, environmentId } = input;
  const { vars } = await loadStackInterpolationVars(input);
  const secretKeys = environmentId
    ? await listSecretProjectEnvKeys({ projectId, environmentId })
    : new Set<string>();
  // The stack's own row replaces a same-named project one, its flag included.
  for (const row of await listStackEnvVars(input.stackResourceId)) {
    if (row.isSecret || row.sealed) secretKeys.add(row.key);
    else secretKeys.delete(row.key);
  }
  for (const [key, value] of Object.entries(vars)) {
    if (value.includes("${{vault.")) secretKeys.add(key);
  }
  return { vars: await resolveVaultInProjectVars(vars, input.organizationId), secretKeys };
}
