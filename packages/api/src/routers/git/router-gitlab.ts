/**
 * Connecting a GitLab. Split from ./index.ts for size.
 *
 * It stores a credential every project in the organization builds with, so it
 * needs `organization:update`, like removing a provider does. Letting the host
 * be on a private address is not an organization's decision: it opens a path
 * into the network the control plane runs in, so that part needs the
 * installation administrator.
 */
import { matchError } from "better-result";

import { requirePermission } from "../..";
import { authorizeCapability } from "../../authz/capability";
import { connectGitlab } from "../../git/gitlab-connect";
import { getInstallationForOrg } from "./queries";

export const gitlabRouter = {
  connectGitlab: requirePermission({ organization: ["update"] }).git.connectGitlab.handler(
    async ({ input, context, errors }) => {
      const organizationId = context.activeOrganizationId;
      if (input.allowPrivateAddress) {
        const admin = await authorizeCapability(context.actor, { scope: "install", mode: "write" });
        if (!admin.allowed) {
          throw errors.FORBIDDEN({
            message: "Only an installation administrator can allow a private address.",
          });
        }
      }
      if (input.installationId) {
        const existing = await getInstallationForOrg({
          installationDbId: input.installationId,
          organizationId,
        });
        if (existing?.provider.kind !== "gitlab") throw errors.NOT_FOUND();
      }
      const connected = await connectGitlab({
        organizationId,
        baseUrl: input.baseUrl,
        token: input.token,
        allowPrivateAddress: input.allowPrivateAddress,
        replace: input.installationId,
      });
      if (connected.isErr()) {
        throw matchError(connected.error, {
          GitlabAddressError: ({ message }) => errors.INVALID_URL({ message }),
          GitlabHostInUseError: ({ message }) => errors.HOST_IN_USE({ message }),
          GitlabError: ({ message, reason }) =>
            reason === "token"
              ? errors.TOKEN_REJECTED({ message })
              : reason === "blocked"
                ? errors.HOST_NOT_ALLOWED({ message })
                : errors.UPSTREAM({ message }),
        });
      }
      context.log.set({
        target: { type: "git_installation", id: connected.value.installationId },
        gitlab: {
          repositories: connected.value.repoCount,
          privateAddressAllowed: input.allowPrivateAddress,
          tokenReplaced: input.installationId !== undefined,
        },
      });
      return connected.value;
    },
  ),
};
