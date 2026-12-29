import type { ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import {
  composeResource,
  netbirdBinding,
  project,
  proxyRoute,
  resource,
  servicePort,
  serviceResource,
} from "@otterdeploy/db/schema";
import { sql, and, eq, isNull, or } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import type { ServiceNetwork } from "../stack/manifest/network";

import { publicScope } from "../caddy/public-scope";
import { resolveRuntimeScope } from "../lib/environment/runtime-scope";
import { networkScopeSuffix, runtimeServiceName } from "../lib/environment/scoping";
import { PrivateAccessError, UnsafeTargetError } from "./netbird-services";
import { chooseHttpPort } from "./private-port";
import {
  type Binding,
  type PrivateProjectRef,
  type PrivateTx,
  activeProfile,
  networkPolicy,
  ownedProject,
  pending,
} from "./private-project";

interface EndpointRef extends PrivateProjectRef {
  resourceId: ResourceId;
  child?: string;
}
async function resolveOwner(ref: EndpointRef, tx: PrivateTx | typeof db) {
  const [row] = await tx
    .select({ owner: resource, svc: serviceResource, stack: composeResource.resourceId })
    .from(resource)
    .leftJoin(serviceResource, eq(serviceResource.resourceId, resource.id))
    .leftJoin(composeResource, eq(composeResource.resourceId, resource.id))
    .where(
      and(
        eq(resource.id, ref.resourceId),
        eq(resource.projectId, ref.projectId),
        isNull(resource.previewId),
      ),
    );
  if (!row || (ref.child ? !row.stack : !row.svc))
    throw new PrivateAccessError("Service not found in this project.");
  const ownerId = row.svc?.stackId ?? row.owner.id;
  const child = ref.child ?? row.svc?.composeService ?? "";
  if (row.svc?.stackId && !child)
    throw new PrivateAccessError("Redeploy this stack to identify its Compose child.");
  return { ownerId, child, environmentId: row.owner.environmentId, svc: row.svc, owner: row.owner };
}

function onNetwork(
  svc: Pick<typeof serviceResource.$inferSelect, "networkName" | "extraNetworks">,
  scope: Parameters<typeof networkScopeSuffix>[0],
  network: string,
) {
  return (
    network === svc.networkName + networkScopeSuffix(scope) || svc.extraNetworks.includes(network)
  );
}

function bindingKey(key: { ownerId: ResourceId; child: string }) {
  return and(eq(netbirdBinding.ownerId, key.ownerId), eq(netbirdBinding.child, key.child));
}

export async function hasPrivateBinding(resourceId: ResourceId) {
  const [row] = await db
    .select({ id: netbirdBinding.id })
    .from(serviceResource)
    .innerJoin(
      netbirdBinding,
      or(
        eq(netbirdBinding.resourceId, serviceResource.resourceId),
        and(
          eq(netbirdBinding.ownerId, serviceResource.stackId),
          eq(netbirdBinding.child, serviceResource.composeService),
        ),
      ),
    )
    .where(eq(serviceResource.resourceId, resourceId));
  return !!row;
}

export async function readEndpoint(
  tx: PrivateTx,
  key: Pick<Binding, "ownerId" | "child" | "projectId" | "environmentId" | "network">,
) {
  const [row] = await tx
    .select({ svc: serviceResource, res: resource, main: project.environmentId })
    .from(serviceResource)
    .innerJoin(resource, eq(resource.id, serviceResource.resourceId))
    .innerJoin(project, eq(project.id, resource.projectId))
    .where(
      and(
        eq(resource.projectId, key.projectId),
        isNull(resource.previewId),
        key.child
          ? and(
              eq(serviceResource.stackId, key.ownerId),
              eq(serviceResource.composeService, key.child),
            )
          : and(eq(serviceResource.resourceId, key.ownerId), isNull(serviceResource.stackId)),
      ),
    )
    .for("update", { of: serviceResource });
  if (!row) return null;
  const { svc, res } = row;
  if ((res.environmentId ?? row.main) !== (key.environmentId ?? row.main))
    throw new UnsafeTargetError("Service environment changed.");
  const scope = await resolveRuntimeScope(res);
  if (!onNetwork(svc, scope, key.network))
    throw new UnsafeTargetError(
      "Attach the service to the approved project network " + key.network + " and redeploy.",
    );
  const host = runtimeServiceName(svc.serviceName, scope);
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(host))
    throw new PrivateAccessError("Invalid internal service name.");
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${host}, 8407))`);
  const [route] = await tx
    .select({ id: proxyRoute.id })
    .from(proxyRoute)
    .where(
      and(
        or(eq(proxyRoute.resourceId, res.id), sql`lower(${proxyRoute.upstreamHost}) = ${host}`),
        publicScope(),
      ),
    )
    .limit(1);
  if (svc.publicEnabled || svc.publicDomain || svc.previewsEnabled || route)
    throw new PrivateAccessError(
      "Remove public domains and previews before enabling NetBird HTTPS.",
    );
  const ports = await tx
    .select()
    .from(servicePort)
    .where(eq(servicePort.serviceResourceId, res.id));
  if (ports.some((p) => p.appProtocol !== "http" || p.protocol !== "tcp"))
    throw new PrivateAccessError(
      "Remove published TCP or UDP ports before enabling NetBird HTTPS.",
    );
  return { resourceId: res.id, host, ports };
}

export async function serviceAccess(ref: EndpointRef) {
  const policy = await networkPolicy(ref);
  const key = await resolveOwner(ref, db);
  const [[binding], ports] = await Promise.all([
    db.select().from(netbirdBinding).where(bindingKey(key)),
    db.select().from(servicePort).where(eq(servicePort.serviceResourceId, ref.resourceId)),
  ]);
  const attached =
    !!policy.network &&
    !!key.svc &&
    onNetwork(key.svc, await resolveRuntimeScope(key.owner), policy.network.swarmNetwork);
  return {
    ...policy,
    attached,
    hasPorts: ports.length > 0,
    ports: ports
      .filter((p) => p.protocol === "tcp" && p.appProtocol === "http")
      .map((p) => ({ port: p.containerPort, primary: p.isPrimary })),
    binding: binding
      ? {
          enabled: binding.enabled,
          domain: binding.domain,
          status: binding.status,
          lastError: binding.lastError,
          port: binding.port,
          requestedPort: binding.requestedPort,
          checkedAt: binding.checkedAt,
        }
      : null,
  };
}

export async function setServiceAccess(
  ref: EndpointRef,
  network: ServiceNetwork,
  allowImport = false,
) {
  await db.transaction((tx) => saveServiceAccess(tx, ref, network, allowImport));
}

export async function saveServiceAccess(
  tx: PrivateTx,
  ref: EndpointRef,
  network: ServiceNetwork,
  allowImport = false,
) {
  await ownedProject(ref, tx);
  await tx
    .select({ id: project.id })
    .from(project)
    .where(eq(project.id, ref.projectId))
    .for("no key update");
  const { ownerId, child, environmentId } = await resolveOwner(ref, tx);
  const key = { ownerId, child, environmentId };
  const where = bindingKey(key);
  const [existing] = await tx.select().from(netbirdBinding).where(where).for("update");
  if (network.enabled === false) {
    if (existing?.enabled)
      await tx
        .update(netbirdBinding)
        .set({ ...pending, enabled: false, status: "removing" })
        .where(where);
    return;
  }
  if (existing && !existing.enabled)
    throw new PrivateAccessError("Wait for NetBird to confirm withdrawal.");
  const profile = await activeProfile(tx, ref, network.swarmNetwork);
  const requestedPort = network.targetPort ?? null;
  const endpoint = await readEndpoint(tx, { ...key, ...profile });
  const imported = validateSelection(endpoint, ref.child, existing, requestedPort, allowImport);
  const values = {
    imported,
    ...key,
    ...profile,
    organizationId: ref.organizationId,
    resourceId: endpoint?.resourceId ?? null,
    host: endpoint?.host ?? null,
    requestedPort,
  };
  if (existing) {
    await tx
      .update(netbirdBinding)
      .set({ ...pending, requestedPort, imported })
      .where(where);
  } else {
    const domain = "app-" + randomUUID().replaceAll("-", "").slice(0, 20) + "." + profile.suffix;
    await tx.insert(netbirdBinding).values({ ...values, domain });
  }
}

function validateSelection(
  endpoint: Awaited<ReturnType<typeof readEndpoint>>,
  child: string | undefined,
  existing: Binding | undefined,
  requestedPort: number | null,
  allowImport: boolean,
) {
  if (!endpoint && !child) throw new PrivateAccessError("Service not found.");
  if (existing?.resourceId && endpoint?.resourceId !== existing.resourceId)
    throw new PrivateAccessError("The original service has changed.");
  // Only the admin import path can introduce a port absent from metadata.
  if (endpoint)
    chooseHttpPort(
      endpoint.ports,
      requestedPort,
      allowImport || (existing?.imported && existing.requestedPort === requestedPort),
    );
  return !!endpoint && !endpoint.ports.length && requestedPort !== null;
}
