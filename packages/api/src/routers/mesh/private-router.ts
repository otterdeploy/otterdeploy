import { ORPCError } from "@orpc/server";
import { Result } from "better-result";

import { requirePermission } from "../..";
import { serviceAccess, setServiceAccess } from "../../mesh/private-bindings";
import { configureProject, networkPolicy, projectOptions } from "../../mesh/private-project";
import { safePrivateError } from "../../mesh/private-worker";

async function safe<T>(work: () => Promise<T>) {
  const result = await Result.tryPromise({ try: work, catch: safePrivateError });
  if (result.isErr()) throw new ORPCError("BAD_REQUEST", { message: result.error });
  return result.value;
}

export const privateRouter = {
  networkPolicy: requirePermission({ mesh: ["read"] }).mesh.networkPolicy.handler(
    ({ input, context }) =>
      safe(() => networkPolicy({ ...input, organizationId: context.activeOrganizationId })),
  ),
  privateOptions: requirePermission({ mesh: ["update"] }).mesh.privateOptions.handler(
    ({ input, context }) =>
      safe(() => projectOptions({ ...input, organizationId: context.activeOrganizationId })),
  ),
  configurePrivate: requirePermission({
    mesh: ["update"],
    project: ["update"],
  }).mesh.configurePrivate.handler(({ input, context }) =>
    safe(async () => {
      context.log.set({
        target: { type: "project", id: input.projectId },
        netbird: { cluster: input.clusterId, groups: input.groupIds.length },
      });
      await configureProject(
        { projectId: input.projectId, organizationId: context.activeOrganizationId },
        input,
      );
      return { saved: true };
    }),
  ),
  serviceAccess: requirePermission({ mesh: ["read"] }).mesh.serviceAccess.handler(
    ({ input, context }) =>
      safe(() => serviceAccess({ ...input, organizationId: context.activeOrganizationId })),
  ),
  setServiceAccess: requirePermission({ service: ["update"] }).mesh.setServiceAccess.handler(
    ({ input, context }) =>
      safe(async () => {
        const ref = {
          projectId: input.projectId,
          resourceId: input.resourceId,
          organizationId: context.activeOrganizationId,
        };
        context.log.set({
          target: { type: "resource", id: input.resourceId, projectId: input.projectId },
          netbird: {
            enabled: input.network.enabled !== false,
            publicPaths:
              input.network.enabled === false ? 0 : (input.network.publicRoutes?.length ?? 0),
          },
        });
        await setServiceAccess(ref, input.network);
        return serviceAccess(ref);
      }),
  ),
  importServicePort: requirePermission({
    mesh: ["update"],
    service: ["update"],
  }).mesh.importServicePort.handler(({ input, context }) =>
    safe(async () => {
      const ref = {
        projectId: input.projectId,
        resourceId: input.resourceId,
        organizationId: context.activeOrganizationId,
      };
      context.log.set({
        target: { type: "resource", id: input.resourceId, projectId: input.projectId },
        netbird: {
          importedPort: input.network.targetPort,
          publicPaths: input.network.publicRoutes?.length ?? 0,
        },
      });
      await setServiceAccess(ref, input.network, true);
      return serviceAccess(ref);
    }),
  ),
};
