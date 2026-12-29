import type { OrganizationId, ProjectId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import {
  environment,
  meshNetwork,
  netbirdBinding,
  netbirdProject,
  project,
  resource,
  serviceResource,
} from "@otterdeploy/db/schema";
import { and, eq, sql } from "drizzle-orm";

import { decryptForDomain } from "../lib/crypto";
import { sanitizeSlug } from "../routers/service/views";
import { projectNetworkName } from "../swarm/network-name";
import { NetbirdClient } from "./netbird";
import { approvedGroups, PrivateAccessError, usableCluster } from "./netbird-services";

export interface PrivateProjectRef {
  organizationId: OrganizationId;
  projectId: ProjectId;
}
export type Binding = typeof netbirdBinding.$inferSelect;
export type PrivateTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function ownedProject(ref: PrivateProjectRef, tx: PrivateTx | typeof db = db) {
  const [row] = await tx
    .select()
    .from(project)
    .where(and(eq(project.id, ref.projectId), eq(project.organizationId, ref.organizationId)));
  if (!row) throw new PrivateAccessError("Project not found.");
  return row;
}

// Safe for service readers. Never return credentials or project administration options.
export async function networkPolicy(ref: PrivateProjectRef) {
  const owner = await ownedProject(ref);
  const [[profile], [mesh]] = await Promise.all([
    db.select().from(netbirdProject).where(eq(netbirdProject.projectId, ref.projectId)),
    db
      .select({
        status: meshNetwork.status,
        provider: meshNetwork.provider,
        accountId: meshNetwork.accountId,
        managementUrl: meshNetwork.managementUrl,
      })
      .from(meshNetwork)
      .where(eq(meshNetwork.organizationId, ref.organizationId)),
  ]);
  const connected =
    mesh?.status === "connected" &&
    mesh.provider === "netbird" &&
    (!profile ||
      (mesh.accountId === profile.accountId && mesh.managementUrl === profile.managementUrl));
  return {
    connected,
    network: profile
      ? {
          provider: "netbird" as const,
          swarmNetwork: profile.network,
          proxyDomain: profile.suffix,
          groupIds: profile.groupIds,
        }
      : null,
    projectNetwork: projectNetworkName(sanitizeSlug(owner.slug)),
  };
}

export async function privateClient(
  organizationId: OrganizationId,
  expected?: Pick<Binding, "accountId" | "managementUrl">,
) {
  const [mesh] = await db
    .select()
    .from(meshNetwork)
    .where(eq(meshNetwork.organizationId, organizationId));
  if (
    !mesh ||
    mesh.provider !== "netbird" ||
    mesh.status !== "connected" ||
    !mesh.accountId ||
    !mesh.apiTokenCiphertext ||
    !mesh.managementUrl.startsWith("https://")
  ) {
    throw new PrivateAccessError("Connect NetBird over HTTPS in Workspace settings.");
  }
  if (
    expected &&
    (mesh.accountId !== expected.accountId || mesh.managementUrl !== expected.managementUrl)
  ) {
    throw new PrivateAccessError("Reconnect the original NetBird management account.");
  }
  const client = new NetbirdClient({
    managementUrl: mesh.managementUrl,
    token: await decryptForDomain(mesh.apiTokenCiphertext, "mesh-creds"),
  });
  if ((await client.account()).id !== mesh.accountId)
    throw new PrivateAccessError("NetBird account changed. Reconnect the original account.");
  return { client, accountId: mesh.accountId, managementUrl: mesh.managementUrl };
}

export async function projectOptions(ref: PrivateProjectRef) {
  const owner = await ownedProject(ref);
  const { client, accountId, managementUrl } = await privateClient(ref.organizationId);
  const [clusters, groups, environments, services, [profile], bindings] = await Promise.all([
    client.listPrivateClusters(),
    client.listGroups(),
    db.select().from(environment).where(eq(environment.projectId, ref.projectId)),
    db
      .select({ extra: serviceResource.extraNetworks })
      .from(serviceResource)
      .innerJoin(resource, eq(resource.id, serviceResource.resourceId))
      .where(eq(resource.projectId, ref.projectId)),
    db.select().from(netbirdProject).where(eq(netbirdProject.projectId, ref.projectId)),
    db
      .select({
        domain: netbirdBinding.domain,
        status: netbirdBinding.status,
        lastError: netbirdBinding.lastError,
      })
      .from(netbirdBinding)
      .where(eq(netbirdBinding.projectId, ref.projectId)),
  ]);
  const slug = sanitizeSlug(owner.slug);
  const projectNetwork = projectNetworkName(slug);
  const networks = new Set([projectNetwork, ...services.flatMap((s) => s.extra)]);
  const profileMismatch =
    !!profile && (profile.accountId !== accountId || profile.managementUrl !== managementUrl);
  for (const env of environments)
    if (env.id !== owner.environmentId) networks.add(projectNetworkName(slug, "-" + env.slug));
  return {
    connection: { provider: "netbird" as const, accountId, managementUrl },
    projectNetwork,
    profileMismatch,
    clusters: clusters.filter(usableCluster).map((c) => ({ id: c.id, address: c.address })),
    groups: groups.filter((g) => g.name.trim().toLowerCase() !== "all"),
    networks: [...networks],
    profile:
      profile && !profileMismatch
        ? { network: profile.network, groupIds: profile.groupIds, clusterId: profile.clusterId }
        : null,
    bindings,
  };
}

export const pending = {
  status: "pending" as const,
  attempts: 0,
  lastError: null,
  nextCheck: sql`now()`,
  revision: sql`${netbirdBinding.revision}+1`,
};

export async function configureProject(
  ref: PrivateProjectRef,
  input: {
    network: string;
    clusterId: string;
    groupIds: string[];
    connection: { provider: "netbird"; accountId: string; managementUrl: string };
  },
) {
  const options = await projectOptions(ref);
  const { connection } = options;
  if (
    connection.accountId !== input.connection.accountId ||
    connection.managementUrl !== input.connection.managementUrl
  )
    throw new PrivateAccessError(
      "Workspace provider changed. Refresh and review the network again.",
    );
  const cluster = options.clusters.find((c) => c.id === input.clusterId);
  if (!cluster || !options.networks.includes(input.network))
    throw new PrivateAccessError(
      "Choose an online private cluster and a network belonging to this project.",
    );
  const profile = {
    projectId: ref.projectId,
    managementUrl: connection.managementUrl,
    accountId: connection.accountId,
    clusterId: cluster.id,
    suffix: cluster.address,
    network: input.network,
    groupIds: approvedGroups(input.groupIds, options.groups),
  };
  await db.transaction(async (tx) => {
    await tx
      .select({ id: project.id })
      .from(project)
      .where(eq(project.id, ref.projectId))
      .for("update");
    await requireConnection(tx, ref, connection);
    const [existing] = await tx
      .select()
      .from(netbirdBinding)
      .where(eq(netbirdBinding.projectId, ref.projectId))
      .limit(1);
    if (
      existing &&
      (existing.accountId !== profile.accountId ||
        existing.managementUrl !== profile.managementUrl ||
        existing.clusterId !== profile.clusterId ||
        existing.suffix !== profile.suffix ||
        existing.network !== profile.network)
    ) {
      throw new PrivateAccessError(
        "Withdraw private services before changing the account, cluster or network.",
      );
    }
    await tx
      .insert(netbirdProject)
      .values(profile)
      .onConflictDoUpdate({ target: netbirdProject.projectId, set: profile });
    await tx
      .update(netbirdBinding)
      .set({ ...pending, groupIds: profile.groupIds })
      .where(and(eq(netbirdBinding.projectId, ref.projectId), eq(netbirdBinding.enabled, true)));
  });
}

/** Pin a new binding to the same connected account the admin approved. */
export async function activeProfile(tx: PrivateTx, ref: PrivateProjectRef, swarmNetwork: string) {
  const [profile] = await tx
    .select()
    .from(netbirdProject)
    .where(eq(netbirdProject.projectId, ref.projectId));
  if (!profile) throw new PrivateAccessError("Set up NetBird in project settings first.");
  if (swarmNetwork !== profile.network)
    throw new PrivateAccessError(
      "NetBird requires the approved Swarm network " + profile.network + ".",
    );
  await requireConnection(tx, ref, profile);
  return profile;
}

async function requireConnection(
  tx: PrivateTx,
  ref: PrivateProjectRef,
  profile: Pick<Binding, "accountId" | "managementUrl">,
) {
  const [matching] = await tx
    .select({ id: meshNetwork.organizationId })
    .from(meshNetwork)
    .where(
      and(
        eq(meshNetwork.organizationId, ref.organizationId),
        eq(meshNetwork.provider, "netbird"),
        eq(meshNetwork.managementUrl, profile.managementUrl),
        eq(meshNetwork.accountId, profile.accountId),
        eq(meshNetwork.status, "connected"),
      ),
    )
    .for("share");
  if (!matching)
    throw new PrivateAccessError(
      "Reconnect the original NetBird account in Workspace settings or review the project network.",
    );
}
