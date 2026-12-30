import type { ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { netbirdBinding } from "@otterdeploy/db/schema/netbird";
import { and, eq } from "drizzle-orm";

import type { CurrentCompose } from "../../stack/manifest/diff";
import type { NetbirdNetwork } from "../../stack/manifest/network";

export async function loadPrivateState(projectId: ProjectId) {
  const bindings = await db
    .select({
      owner: netbirdBinding.ownerId,
      child: netbirdBinding.child,
      swarmNetwork: netbirdBinding.network,
      targetPort: netbirdBinding.requestedPort,
      domain: netbirdBinding.domain,
      publicRoutes: netbirdBinding.publicRoutes,
    })
    .from(netbirdBinding)
    .where(and(eq(netbirdBinding.projectId, projectId), eq(netbirdBinding.enabled, true)));
  const byOwner = new Map<ResourceId, Map<string, NetbirdNetwork>>();
  for (const binding of bindings) {
    const children = byOwner.get(binding.owner) ?? new Map<string, NetbirdNetwork>();
    children.set(binding.child, {
      provider: "netbird",
      swarmNetwork: binding.swarmNetwork,
      targetPort: binding.targetPort ?? undefined,
      domain: binding.domain,
      publicRoutes: binding.publicRoutes,
    });
    byOwner.set(binding.owner, children);
  }
  return {
    service: (id: ResourceId) => ({ network: byOwner.get(id)?.get("") }),
    compose: ({ id, name }: { id: ResourceId; name: string }): CurrentCompose => {
      const children = byOwner.get(id);
      return children ? { name, networks: Object.fromEntries(children) } : { name };
    },
  };
}

/** Each service's live public domains, from its proxy routes. */
export function groupDomainsByService(
  routes: readonly { resourceId: string | null; domain: string }[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of routes) {
    if (r.resourceId) out.set(r.resourceId, [...(out.get(r.resourceId) ?? []), r.domain]);
  }
  return out;
}
