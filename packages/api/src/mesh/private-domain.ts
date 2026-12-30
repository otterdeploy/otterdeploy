import {
  environment,
  netbirdBinding,
  organization,
  platformSettings,
  project,
  proxyRoute,
} from "@otterdeploy/db/schema";
import { netbirdDomain } from "@otterdeploy/shared/netbird-routes";
import { and, eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";

import type { NetbirdNetwork } from "../stack/manifest/network";
import type { Binding, PrivateProjectRef, PrivateTx } from "./private-project";

import { verifyDomainTxt } from "../lib/dns-verify";
import { platformApexFor } from "../routers/service/domain-rules";
import { PrivateAccessError } from "./netbird-services";

// The TXT value is public proof of intent for this project and this exact
// hostname. Never use the NetBird ownership marker as a DNS challenge.
export function hostnameProof(projectId: string, domain: string) {
  return (
    "od-netbird-" +
    createHash("sha256")
      .update(projectId + "/" + domain)
      .digest("hex")
  );
}

async function verifyHostname(tx: PrivateTx, ref: PrivateProjectRef, domain: string) {
  const [sources] = await tx
    .select({
      projectCustomDomain: project.customDomain,
      projectCustomDomainVerifiedAt: project.customDomainVerifiedAt,
      orgBaseDomain: organization.baseDomain,
      orgBaseDomainVerifiedAt: organization.baseDomainVerifiedAt,
    })
    .from(project)
    .innerJoin(organization, eq(organization.id, project.organizationId))
    .where(and(eq(project.id, ref.projectId), eq(organization.id, ref.organizationId)));
  if (sources && platformApexFor(domain, { ...sources, localBaseDomain: null })?.verified) return;
  const proof = await verifyDomainTxt({
    domain,
    expectedToken: hostnameProof(ref.projectId, domain),
  });
  if (!proof.ok)
    throw new PrivateAccessError(
      "Verify the hostname first. Add TXT " +
        proof.recordName +
        " with value " +
        proof.expected +
        " and retry.",
    );
}

function validHostname(domain: string, suffix: string) {
  return (
    netbirdDomain.safeParse(domain).success && domain.slice(domain.indexOf(".") + 1) === suffix
  );
}

async function assertAvailable(tx: PrivateTx, domain: string) {
  const [route] = await tx
    .select({ id: proxyRoute.id })
    .from(proxyRoute)
    .where(sql`lower(${proxyRoute.domain}) = ${domain}`)
    .limit(1);
  const [reserved] = await tx
    .select({ id: netbirdBinding.id })
    .from(netbirdBinding)
    .where(eq(netbirdBinding.domain, domain))
    .limit(1);
  const [control] = await tx
    .select({ id: platformSettings.id })
    .from(platformSettings)
    .where(sql`lower(${platformSettings.controlPlaneFqdn}) = ${domain}`)
    .limit(1);
  if (route || reserved || control)
    throw new PrivateAccessError("This hostname is already reserved.");
}

export async function checkPrivateDomain(
  tx: PrivateTx,
  ref: PrivateProjectRef,
  network: NetbirdNetwork,
  suffix: string,
  environmentId: Binding["environmentId"],
  existing?: Pick<Binding, "domain" | "domainVerifiedAt">,
) {
  if (existing && network.domain && existing.domain !== network.domain)
    throw new PrivateAccessError("Withdraw the existing NetBird hostname before changing it.");
  const domain = network.domain ?? existing?.domain;
  const publishing = !!network.publicRoutes?.length;
  if (publishing) await requirePublicEnvironment(tx, environmentId);
  if (!domain) {
    if (publishing) throw new PrivateAccessError("Set network.domain before publishing paths.");
    return null;
  }
  if (!validHostname(domain, suffix))
    throw new PrivateAccessError("Use one hostname directly under " + suffix + ".");
  if (!existing) await assertAvailable(tx, domain);
  if (existing && (existing.domainVerifiedAt || !publishing)) return existing.domainVerifiedAt;
  await verifyHostname(tx, ref, domain);
  return sql`now()`;
}

async function requirePublicEnvironment(tx: PrivateTx, id: Binding["environmentId"]) {
  const [env] = id
    ? await tx
        .select({ protected: environment.protected })
        .from(environment)
        .where(eq(environment.id, id))
    : [];
  if (!env || env.protected)
    throw new PrivateAccessError("Public paths require an unprotected environment.");
}
