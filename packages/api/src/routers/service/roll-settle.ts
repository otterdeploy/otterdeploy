/**
 * What a service's base roll leaves behind once the runtime has answered: the
 * resource's status, the env it runs with, and its routes' port. Split out of
 * redeploy.ts (line cap).
 */
import { Result } from "better-result";

import type { SwarmServiceRuntime } from "../../swarm";

import { reconcile } from "../../caddy";
import {
  getPrimaryHttpPort,
  markServiceEnvApplied,
  type ServiceRecord,
  updateServiceResourceStatus,
} from "./queries";
import { pointRoutesAtPort } from "./route-upstreams";

/** The resource status a roll leaves behind: `invalid` only when nothing
 *  healthy is serving (a rolled-back roll still has the previous version). */
function resourceStatusAfter(result: SwarmServiceRuntime): "valid" | "invalid" {
  return result.status === "error" && !result.rolledBack ? "invalid" : "valid";
}

/**
 * After a base (non-preview) roll: the resource's status follows the runtime,
 * and a spec that reached the runtime and stayed (not rolled back) carries the
 * env as read at `envReadAt`; otherwise the saved env stays pending.
 */
export async function settleBaseRoll(
  record: ServiceRecord,
  result: SwarmServiceRuntime,
  reachedRuntime: boolean,
  envReadAt: Date,
): Promise<void> {
  // Overtaken before it touched anything: the newer roll settles this.
  if (result.undecided && !reachedRuntime) return;
  const resourceId = record.service.resourceId;
  await updateServiceResourceStatus(resourceId, resourceStatusAfter(result));
  if (!reachedRuntime || result.rolledBack) return;
  await markServiceEnvApplied(resourceId, envReadAt);
  await followPrimaryPort(record);
}

/**
 * The roll landed: the container now listens on the record's primary http
 * port, so its routes must dial that port too. A port change saved by the
 * Settings tab or a manifest apply reaches here through the roll it triggers,
 * and one that rides a build reaches here through the build's own roll, so the
 * edge moves exactly when the container does. A no-op whenever the routes
 * already match, which is every roll that did not change a port.
 */
async function followPrimaryPort(record: ServiceRecord): Promise<void> {
  const primary = getPrimaryHttpPort(record.ports);
  if (!primary) return;
  const changed = await pointRoutesAtPort(record.service.resourceId, {
    port: primary.containerPort,
  });
  if (changed.length === 0) return;
  // Best effort: the rows are already right, and they are what the edge
  // converges on. From the build worker this load cannot reach the edge; the
  // server's edge watch sees the routes move and loads them within a tick.
  await Result.tryPromise({ try: () => reconcile(), catch: (cause) => cause });
}
