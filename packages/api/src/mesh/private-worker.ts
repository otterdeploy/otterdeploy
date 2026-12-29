import { db } from "@otterdeploy/db";
import { deployment, netbirdBinding, project, resource } from "@otterdeploy/db/schema";
import { Result } from "better-result";
import { and, asc, desc, isNull, eq, lte, sql } from "drizzle-orm";
import { log } from "evlog";

import {
  approvedGroups,
  PrivateAccessError,
  UnsafeTargetError,
  usableCluster,
} from "./netbird-services";
import { readEndpoint } from "./private-bindings";
import { chooseHttpPort } from "./private-port";
import { type Binding, privateClient, type PrivateTx } from "./private-project";
import { verifyRuntime } from "./private-runtime";
import { publishPrivate, suspendRevoked, withdrawPrivate } from "./private-sync";
import { MeshProviderError } from "./types";

export function safePrivateError(error: unknown) {
  if (error instanceof PrivateAccessError) return error.message;
  if (error instanceof MeshProviderError && error.isAuthFailure)
    return "Check the NetBird management token and its reverse proxy permissions.";
  return "Could not verify NetBird HTTPS. Check NetBird connectivity and the service configuration.";
}

async function reconcile(tx: PrivateTx, row: Binding, check: typeof verifyRuntime) {
  const where = eq(netbirdBinding.id, row.id);
  const [owner] = await tx
    .select({ id: resource.id })
    .from(resource)
    .innerJoin(project, eq(project.id, resource.projectId))
    .where(
      and(
        eq(project.organizationId, row.organizationId),
        eq(project.id, row.projectId),
        eq(resource.id, row.ownerId),
      ),
    );
  const { client } = await privateClient(row.organizationId, row);
  if (!owner || !row.enabled) {
    await withdrawPrivate(client, row);
    await tx.delete(netbirdBinding).where(where);
    return "removed";
  }
  const target = await Result.tryPromise({
    try: () => readyTarget(tx, row, check),
    catch: (cause) => cause,
  });
  if (target.isErr()) {
    await suspendRevoked(client, row, target.error instanceof UnsafeTargetError);
    throw target.error;
  }
  const { host, port } = target.value;
  const [clusters, groups] = await Promise.all([client.listPrivateClusters(), client.listGroups()]);
  if (
    !clusters.some((c) => c.id === row.clusterId && c.address === row.suffix && usableCluster(c))
  ) {
    throw new PrivateAccessError(
      "Waiting for the approved private NetBird cluster to come online.",
    );
  }
  const groupIds = approvedGroups(row.groupIds, groups);
  await publishPrivate(client, { ...row, host, port, groupIds }, async (remoteId) => {
    await tx.update(netbirdBinding).set({ remoteId }).where(where);
  });
  await tx
    .update(netbirdBinding)
    .set({
      observedRevision: row.revision,
      status: "active",
      lastError: null,
      attempts: 0,
      checkedAt: new Date(),
      nextCheck: new Date(Date.now() + 120_000),
    })
    .where(where);
  return "active";
}

// One row per transaction. SKIP LOCKED lets other controllers work on other
// bindings while this one verifies a write. No stale work can clear newer intent.
export async function reconcileNextPrivate(check = verifyRuntime) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(netbirdBinding)
      .where(lte(netbirdBinding.nextCheck, sql`now()`))
      .orderBy(asc(netbirdBinding.enabled), asc(netbirdBinding.nextCheck))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!row) return false;
    const result = await Result.tryPromise({
      try: () => reconcile(tx, row, check),
      catch: safePrivateError,
    });
    if (result.isErr()) {
      const delay = Math.min(300_000, 10_000 * 2 ** Math.min(row.attempts, 5));
      await tx
        .update(netbirdBinding)
        .set({
          status: "error",
          lastError: result.error,
          attempts: row.attempts + 1,
          checkedAt: new Date(),
          nextCheck: new Date(Date.now() + delay),
        })
        .where(eq(netbirdBinding.id, row.id));
    }
    if (row.status !== "active" || result.isErr())
      log.info({
        netbird: {
          binding: row.id,
          revision: row.revision,
          result: result.isOk() ? result.value : "retry",
        },
      });
    return true;
  });
}

export function startPrivateWorker() {
  let busy = false;
  let stopped = false;
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    const result = await Result.tryPromise(async () => {
      for (let i = 0; i < 20 && !stopped; i++) if (!(await reconcileNextPrivate())) break;
    });
    busy = false;
    if (result.isErr()) log.warn({ netbird: { event: "reconcile-failed" } });
  };
  void tick();
  const timer = setInterval(() => void tick(), 5000);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function readyTarget(tx: PrivateTx, row: Binding, check: typeof verifyRuntime) {
  const service = await readEndpoint(tx, row);
  if (!service) throw new PrivateAccessError("Waiting for the Compose child to be deployed.");
  if (row.resourceId && service.resourceId !== row.resourceId)
    throw new UnsafeTargetError("The original service has been replaced.");
  const port = chooseHttpPort(service.ports, row.requestedPort, row.imported);
  const { resourceId, host } = service;
  await tx
    .update(netbirdBinding)
    .set({ resourceId, host, port })
    .where(eq(netbirdBinding.id, row.id));
  const [latest] = await tx
    .select({ status: deployment.status })
    .from(deployment)
    .where(and(eq(deployment.resourceId, resourceId), isNull(deployment.previewId)))
    .orderBy(desc(deployment.createdAt))
    .limit(1);
  if (latest && latest.status !== "running") {
    throw new PrivateAccessError("Waiting for a successful deployment.");
  }
  await check({ resourceId, host, network: row.network });
  return { host, port };
}
