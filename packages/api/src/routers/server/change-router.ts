/**
 * What an operator changes about a server that is already there: its name, its
 * role, whether it takes new work. Split out of index.ts (line cap).
 */
import { matchError } from "better-result";

import { requirePermission } from "../..";
import { recordAuditChanges } from "../../audit/changes";
import { setServerAvailability } from "./availability";
import { getServerInOrg } from "./queries";
import { renameServer } from "./rename";
import { setServerRole } from "./role";

export const serverChangeRouter = {
  setAvailability: requirePermission({ server: ["update"] }).server.setAvailability.handler(
    async ({ input, context, errors }) => {
      context.log.set({ target: { type: "server", id: input.id } });
      const result = await setServerAvailability(
        {
          id: input.id,
          availability: input.availability,
          organizationId: context.activeOrganizationId,
        },
        context.log,
      );
      if (result.isErr()) {
        throw matchError(result.error, {
          ServerNotFoundError: () => errors.NOT_FOUND(),
          SwarmUnavailableError: () => errors.SWARM_UNAVAILABLE(),
          SwarmNodeNotFoundError: () => errors.NODE_NOT_FOUND(),
          SwarmNodeUpdateError: () => errors.UPDATE_FAILED(),
        });
      }
      return result.value;
    },
  ),

  rename: requirePermission({ server: ["update"] }).server.rename.handler(
    async ({ input, context, errors }) => {
      context.log.set({ target: { type: "server", id: input.id } });
      const { activeOrganizationId: organizationId } = context;
      const before = await getServerInOrg({ serverId: input.id, organizationId });
      const result = await renameServer({ ...input, organizationId });
      if (result.isErr()) {
        throw matchError(result.error, {
          ServerNotFoundError: () => errors.NOT_FOUND(),
          ServerNameTakenError: (e) => errors.NAME_TAKEN({ message: e.message }),
        });
      }
      recordAuditChanges(context, {
        before: { name: before?.name },
        after: { name: result.value.server.name },
      });
      return result.value;
    },
  ),

  setRole: requirePermission({ server: ["update"] }).server.setRole.handler(
    async ({ input, context, errors }) => {
      context.log.set({ target: { type: "server", id: input.id } });
      const result = await setServerRole(
        {
          id: input.id,
          role: input.role,
          organizationId: context.activeOrganizationId,
        },
        context.log,
      );
      if (result.isErr()) {
        throw matchError(result.error, {
          ServerNotFoundError: () => errors.NOT_FOUND(),
          SwarmUnavailableError: () => errors.SWARM_UNAVAILABLE(),
          SwarmNodeNotFoundError: () => errors.NODE_NOT_FOUND(),
          SwarmLastManagerError: () => errors.LAST_MANAGER(),
          SwarmLeaderDemoteError: () => errors.LEADER(),
          SwarmNodeUpdateError: () => errors.UPDATE_FAILED(),
        });
      }
      return result.value;
    },
  ),
};
