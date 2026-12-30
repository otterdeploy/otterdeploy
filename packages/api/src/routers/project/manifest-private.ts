import type { ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { netbirdBinding } from "@otterdeploy/db/schema";
import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { Change } from "../../stack/manifest";
import type { ApplyContext } from "./manifest-apply-phases";

import { resolveRuntimeScope } from "../../lib/environment/runtime-scope";
import { networkScopeSuffix } from "../../lib/environment/scoping";
import { PrivateAccessError } from "../../mesh/netbird-services";
import { readEndpoint, setServiceAccess } from "../../mesh/private-bindings";
import { checkPrivateDomain } from "../../mesh/private-domain";
import { activeProfile, ownedProject } from "../../mesh/private-project";
import { networkChanged, type ServiceNetwork } from "../../stack/manifest/network";
import { deriveServiceNames } from "../service/inputs";
import { ManifestApplySkipError } from "./errors";

interface AccessSpec {
  network?: ServiceNetwork;
}
/** Refuse an invalid selection before rolling a new image, particularly when
 * the existing service still has a public route. The binding transaction
 * independently checks the selected network again before saving. */
export async function checkManifestNetwork(
  ctx: ApplyContext,
  name: string,
  spec: AccessSpec,
  ownerId?: ResourceId,
) {
  const { network } = spec;
  if (!network || network.enabled === false) return Result.ok(undefined);
  return Result.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        const owner = await ownedProject(ctx, tx);
        const profile = await activeProfile(tx, ctx, network.swarmNetwork);
        if (network.domain || network.publicRoutes?.length) {
          const [existing] = ownerId
            ? await tx
                .select()
                .from(netbirdBinding)
                .where(
                  and(
                    eq(netbirdBinding.ownerId, ownerId),
                    eq(netbirdBinding.child, ""),
                    eq(netbirdBinding.projectId, ctx.projectId),
                  ),
                )
            : [];
          await checkPrivateDomain(tx, ctx, network, profile.suffix, ctx.environmentId, existing);
        }
        if (ownerId) {
          const endpoint = await readEndpoint(tx, {
            ownerId,
            child: "",
            environmentId: ctx.environmentId,
            projectId: ctx.projectId,
            network: profile.network,
          });
          if (!endpoint) throw new PrivateAccessError("Service not found in this project.");
          return;
        }
        const scope = await resolveRuntimeScope(ctx);
        const { networkName } = deriveServiceNames(owner.slug, name);
        if (profile.network !== networkName + networkScopeSuffix(scope))
          throw new PrivateAccessError(
            "Deploy internally first, then attach the approved Swarm network " +
              profile.network +
              " and enable NetBird HTTPS.",
          );
      }),
    catch: (cause) =>
      new ManifestApplySkipError({
        resource: "service",
        name,
        reason:
          cause instanceof PrivateAccessError
            ? cause.message
            : "Could not verify the NetBird network.",
      }),
  });
}

export async function applyPrivate(
  ctx: ApplyContext,
  name: string,
  resourceId: ResourceId,
  spec: AccessSpec,
  options: { child?: string; created?: boolean } = {},
) {
  const { network } = spec;
  const { child } = options;
  const old = options.created ? undefined : currentAccess(ctx, name, child);
  if (!network || !networkChanged(network, old)) return Result.ok(undefined);
  return Result.tryPromise({
    try: () =>
      setServiceAccess(
        { projectId: ctx.projectId, organizationId: ctx.organizationId, resourceId, child },
        network.enabled === false
          ? network
          : { ...network, targetPort: network.targetPort ?? old?.targetPort },
      ),
    catch: (cause) =>
      new ManifestApplySkipError({
        resource: child ? "compose" : "service",
        name,
        reason:
          (child ? child + ": " : "") +
          (cause instanceof PrivateAccessError
            ? cause.message
            : "Could not save the NetBird network. Check project settings."),
      }),
  });
}
/** The diff for this service changed only networking, with no container change. */
export function networkingOnly(change: Change): boolean {
  const fields = change.details?.fields;
  const keys =
    fields && typeof fields === "object" && !Array.isArray(fields) ? Object.keys(fields) : [];
  return keys.length > 0 && keys.every((k) => ["domains", "network"].includes(k));
}

function currentAccess(ctx: ApplyContext, name: string, child?: string) {
  return child
    ? ctx.current.composes[name]?.networks?.[child]
    : ctx.current.services[name]?.network;
}
