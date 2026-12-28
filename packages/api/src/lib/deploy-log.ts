/**
 * Lightweight writer for a deployment's log channel. Used by deploy paths
 * that run in-process (no builder): direct compose rollouts and database
 * provisioning (image pulls). The builder writes `deployment_log` scrollback
 * + Redis live-tail for git/build stacks; without this, those in-process
 * deploys wrote nothing and their log views rendered empty.
 *
 * Mirrors apps/builder/src/log-stream.ts in miniature: each line is published
 * to `deployment:{id}:logs` immediately (live tail) and appended to
 * `deployment_log` (scrollback). Volume is a handful of system lines per
 * deploy, so writes go through a simple ordered chain instead of batching.
 * Best-effort throughout: a log failure must never fail a deploy.
 */
import type { DeploymentId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { deploymentLog } from "@otterdeploy/db/schema/build";
import { hasPrefix, ID_PREFIX } from "@otterdeploy/shared/id";
import { log as globalLog } from "evlog";

import { createRedis } from "./redis";

export interface StackDeployLog {
  /** Append one system line (non-blocking; ordering preserved). */
  line(line: string): void;
  /** Flush pending writes and release the Redis publisher. */
  close(): Promise<void>;
}

/** A no-op log for callers that don't track a deployment row. */
export const nullStackDeployLog: StackDeployLog = {
  line: () => undefined,
  close: async () => undefined,
};

export function createStackDeployLog(
  deploymentId: DeploymentId,
  /** Which log the lines land in. Image pulls are `build` (the default); the
   *  rollout's readiness and cutover lines are `deploy`, beside the builder's
   *  own "updating service" / "deployment running" lines. */
  phase: "build" | "deploy" = "build",
): StackDeployLog {
  const channel = `deployment:${deploymentId}:logs`;
  const publisher = createRedis();
  let chain: Promise<void> = Promise.resolve();

  return {
    line(line: string) {
      const ts = new Date();
      // Fire-and-forget pub/sub. A missing live viewer or a publish failure
      // is never worth failing the deploy over.
      publisher
        .publish(channel, JSON.stringify({ stream: "system", phase, line, ts: ts.toISOString() }))
        .catch(() => undefined);
      chain = chain
        .then(() =>
          db
            .insert(deploymentLog)
            .values({ deploymentId, stream: "system", line, ts, phase })
            .then(() => undefined),
        )
        .catch((err) => {
          globalLog.warn({
            compose: { event: "deploy-log-write-failed", deploymentId },
            error: err instanceof Error ? err.message : String(err),
          });
        });
    },
    async close() {
      await chain;
      publisher.close();
    },
  };
}

/** The log of the deployment a runtime spec serves. The spec carries the id as
 *  a plain string, so the brand is recovered with a real prefix check. */
export function deployLogOf(
  deploymentId: string | null | undefined,
  phase: "build" | "deploy",
): StackDeployLog {
  return deploymentId && hasPrefix(deploymentId, ID_PREFIX.deployment)
    ? createStackDeployLog(deploymentId, phase)
    : nullStackDeployLog;
}
