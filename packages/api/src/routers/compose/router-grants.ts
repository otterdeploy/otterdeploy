/** What an installation administrator allows one stack (./grants.ts). */
import { requireInstallAdminPermission } from "../..";
import { recordAuditChanges } from "../../audit/changes";
import { setCapabilityGrant, setDockerSocketGrant, stackGrants } from "./grants";
import { getComposeRecordInOrg } from "./queries";
import { toView } from "./view";

export const composeGrantsRouter = {
  // Install admin AND the org's service:update. Install-admin status alone is
  // not enough to touch a project (requireInstallAdminPermission), and no org
  // role, owner included, can grant host root. Audited by the
  // procedure trail; the diff names the grant that changed.
  setDockerSocketGrant: requireInstallAdminPermission({
    service: ["update"],
  }).compose.setDockerSocketGrant.handler(async ({ input, context, errors }) => {
    const rec = await getComposeRecordInOrg(context.activeOrganizationId, input);
    if (!rec) throw errors.NOT_FOUND();
    // The install-admin gate already refused API keys and anonymous callers,
    // so this is the session user who made the decision.
    await setDockerSocketGrant({
      resourceId: input.resourceId,
      granted: input.granted,
      userId: context.session?.user.id ?? null,
    });
    recordAuditChanges(context, {
      before: { dockerSocketGranted: stackGrants(rec.compose).dockerSocket },
      after: { dockerSocketGranted: input.granted },
    });
    const updated = (await getComposeRecordInOrg(context.activeOrganizationId, input)) ?? rec;
    return toView(updated);
  }),

  // Gated and audited like the socket grant above, for the same reason.
  setCapabilityGrant: requireInstallAdminPermission({
    service: ["update"],
  }).compose.setCapabilityGrant.handler(async ({ input, context, errors }) => {
    const rec = await getComposeRecordInOrg(context.activeOrganizationId, input);
    if (!rec) throw errors.NOT_FOUND();
    const capabilities = [...new Set(input.capabilities)].sort();
    await setCapabilityGrant({
      resourceId: input.resourceId,
      capabilities,
      userId: context.session?.user.id ?? null,
    });
    recordAuditChanges(context, {
      before: { grantedCapabilities: rec.compose.grantedCapabilities },
      after: { grantedCapabilities: capabilities },
    });
    const updated = (await getComposeRecordInOrg(context.activeOrganizationId, input)) ?? rec;
    return toView(updated);
  }),
};
