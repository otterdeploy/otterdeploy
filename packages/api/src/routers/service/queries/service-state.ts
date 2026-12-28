/**
 * Runtime lifecycle state for a service row: the force-update counter, the
 * pause/resume replica flip, and the public-exposure mirrors.
 *
 * Split out of `service.ts`: none of these are part of the patchable spec
 * surface that `updateServiceRecord` owns. They are written by the runtime
 * and edge paths instead.
 */
import type { ResourceId, ServerId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { resource, serviceResource } from "@otterdeploy/db/schema/project";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import type { ServiceResourceRow } from ".";

export async function bumpForceUpdateCounter(resourceId: ResourceId): Promise<number | undefined> {
  const [updated] = await db
    .update(serviceResource)
    .set({ forceUpdateCounter: sql`${serviceResource.forceUpdateCounter} + 1` })
    .where(eq(serviceResource.resourceId, resourceId))
    .returning({ forceUpdateCounter: serviceResource.forceUpdateCounter });
  return updated?.forceUpdateCounter;
}

/**
 * Record that the runtime spec now carries the env as it stood at `readAt`
 * (the instant it was resolved, not the instant the write finished: a
 * variable saved while the roll was in flight must still read as pending).
 * See serviceResource.envAppliedAt.
 */
export async function markServiceEnvApplied(resourceId: ResourceId, readAt: Date): Promise<void> {
  await db
    .update(serviceResource)
    .set({ envAppliedAt: readAt })
    .where(eq(serviceResource.resourceId, resourceId));
}

/**
 * Pause: remember the replica count and desire none. One guarded statement, so
 * of two pauses at once only one remembers a count, and a paused service keeps
 * the one it has. Undefined when it was paused already.
 *
 * Remembers at least 1, so resuming a service that somehow sat at 0 still
 * brings a container back. Kept separate from `updateServiceRecord`:
 * pausedReplicas is runtime lifecycle state, not part of the patchable spec.
 */
export async function markServicePaused(
  resourceId: ResourceId,
): Promise<ServiceResourceRow | undefined> {
  const [updated] = await db
    .update(serviceResource)
    .set({ replicas: 0, pausedReplicas: sql`greatest(${serviceResource.replicas}, 1)` })
    .where(and(eq(serviceResource.resourceId, resourceId), isNull(serviceResource.pausedReplicas)))
    .returning();
  return updated;
}

/** Resume: desire the remembered count again and forget it. Undefined when the
 *  service was not paused. */
export async function markServiceResumed(
  resourceId: ResourceId,
): Promise<ServiceResourceRow | undefined> {
  const [updated] = await db
    .update(serviceResource)
    .set({ replicas: sql`${serviceResource.pausedReplicas}`, pausedReplicas: null })
    .where(
      and(eq(serviceResource.resourceId, resourceId), isNotNull(serviceResource.pausedReplicas)),
    )
    .returning();
  return updated;
}

/**
 * Pin a resource to a server, or clear the pin. Writes the `resource` row (not
 * `service_resource`) because placement applies to databases and compose
 * members too: every resource type is scheduled the same way.
 *
 * Takes a `ServerId`, not a string: the caller has resolved the operator's
 * input to a server of the resource's own organization first
 * (lib/placement-seed.ts `resolvePlacementSeed`), so an id that is not a
 * server, or belongs to another organization, never gets as far as the row.
 */
export async function setResourcePlacement(
  resourceId: ResourceId,
  serverId: ServerId | null,
): Promise<void> {
  await db.update(resource).set({ placementServerId: serverId }).where(eq(resource.id, resourceId));
}

export async function setPublicExposure(input: {
  resourceId: ResourceId;
  enabled: boolean;
  publicDomain: string | null;
}) {
  const [updated] = await db
    .update(serviceResource)
    .set({ publicEnabled: input.enabled, publicDomain: input.publicDomain })
    .where(eq(serviceResource.resourceId, input.resourceId))
    .returning();
  return updated;
}

/** Update only the denormalized primary-domain mirror, leaving the
 *  publicEnabled toggle untouched. Used when the operator picks a new
 *  primary among several hosts: the set of routes (and thus reachability)
 *  doesn't change, just which host the panel/graph/views surface. */
export async function setServicePublicDomain(resourceId: ResourceId, publicDomain: string | null) {
  const [updated] = await db
    .update(serviceResource)
    .set({ publicDomain })
    .where(eq(serviceResource.resourceId, resourceId))
    .returning();
  return updated;
}
