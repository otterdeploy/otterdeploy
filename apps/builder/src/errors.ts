/**
 * Tagged errors for the build pipeline. Each fallible step yields one of
 * these in the `Result.gen` flow (see `pipeline.ts`) instead of throwing a
 * bare `Error`, so failures stay typed and attributable. The deployment row
 * is marked failed off the error's `message`, and `_tag` lets callers branch.
 *
 * `PipelineLoadError` (the load-step error) lives in `load.ts` alongside the
 * loader that throws it.
 */

import type { DeploymentId } from "@otterdeploy/shared/id";

import { TaggedError } from "better-result";

/** Join an Error's `.cause` chain into one message. Drizzle wraps the real
 *  driver error (connection refused, `relation … does not exist`, …) as the
 *  `.cause` of its opaque "Failed query: …", so without walking the chain the
 *  actual reason never reaches the deployment's stored errorMessage, leaving
 *  operators staring at "Failed query" with no cause. Capped at a few levels
 *  and de-duplicated so a message that already embeds its cause isn't doubled. */
function describeCause(cause: unknown, depth = 0): string {
  if (cause instanceof Error) {
    const inner = depth < 5 ? describeCause(cause.cause, depth + 1) : "";
    return inner && !cause.message.includes(inner) ? `${cause.message}: ${inner}` : cause.message;
  }
  if (cause == null) return "";
  if (typeof cause === "string") return cause;
  if (typeof cause === "object") {
    // A non-Error object has no meaningful toString; its JSON is the only
    // honest rendering. Unserializable dumps (circular, all-symbol) yield "".
    try {
      return JSON.stringify(cause) ?? "";
    } catch {
      return "";
    }
  }
  if (
    typeof cause === "number" ||
    typeof cause === "boolean" ||
    typeof cause === "bigint" ||
    typeof cause === "symbol"
  ) {
    return String(cause);
  }
  // Only functions remain; their source text is noise, not a failure reason.
  return "";
}

/** A build step that shells out (clone, railpack, docker) or hits the DB
 *  threw. Wraps the cause with the step label so the failure stays
 *  attributable without a raw `throw new Error`. */
export class BuildStepError extends TaggedError("BuildStepError")<{
  step: string;
  message: string;
  cause: unknown;
}>() {
  constructor(args: { step: string; cause: unknown }) {
    const detail = describeCause(args.cause) || String(args.cause);
    super({
      step: args.step,
      cause: args.cause,
      message: `build step "${args.step}" failed: ${detail}`,
    });
  }
}

/** The rootless build sandbox required to run an untrusted tenant build could
 *  not be readied, and the install has not explicitly opted in to building on
 *  the unisolated host daemon. Failing closed is the point (od-48w): a tenant
 *  `RUN` step must never execute where an escape is host root. `reason` says
 *  why and, when the host needs preparing, the exact command. */
export class BuildIsolationError extends TaggedError("BuildIsolationError")<{
  reason: string;
  message: string;
}>() {
  constructor(reason: string) {
    super({
      reason,
      message: `isolated build sandbox unavailable: ${reason}. The build was refused rather than run unisolated on the host; System health shows the same status. A single-operator install that builds only trusted code can set BUILDER_ALLOW_UNISOLATED=true instead.`,
    });
  }
}

/** The operator's own BuildKit (BUILDKIT_HOST) cannot take this build: it is
 *  misconfigured, or the image has no registry to go to. The message says what
 *  to change. */
export class RemoteBuildError extends TaggedError("RemoteBuildError")<{
  message: string;
}>() {
  constructor(message: string) {
    super({ message });
  }
}

/** The deployment row carries no gitSha / gitRef. It isn't a git-triggered
 *  build, so there's nothing to check out. */
export class InvalidDeploymentError extends TaggedError("InvalidDeploymentError")<{
  deploymentId: DeploymentId;
  message: string;
}>() {
  constructor(deploymentId: DeploymentId) {
    super({
      deploymentId,
      message: "deployment has no gitSha / gitRef, so it is not a git-triggered build",
    });
  }
}

/** `redeployOne` returned an error. The swarm spec couldn't be re-applied. */
export class SwarmUpdateError extends TaggedError("SwarmUpdateError")<{
  message: string;
  cause: unknown;
}>() {
  constructor(cause: { message: string }) {
    super({ cause, message: `swarm update failed: ${cause.message}` });
  }
}

/** A pre/post-deploy lifecycle hook failed. Either the env couldn't be
 *  resolved, the hook container couldn't launch, or a command exited non-zero.
 *  A failed pre-deploy hook aborts the rollout; a failed post-deploy hook marks
 *  the deployment failed even though the new replicas are already live. */
export class DeployHookError extends TaggedError("DeployHookError")<{
  phase: string;
  message: string;
}>() {
  constructor(args: { phase: string; reason: string }) {
    super({
      phase: args.phase,
      message: `${args.phase} hook failed: ${args.reason}`,
    });
  }
}

/** Swarm accepted the spec but the service never converged to healthy. */
export class SwarmConvergenceError extends TaggedError("SwarmConvergenceError")<{
  serviceName: string;
  health: string | null;
  /** Why the runtime did not reach `running` (the readiness gate's verdict,
   *  e.g. "never became ready: nothing accepted a connection on port 3000"). */
  reason: string | null;
  message: string;
}>() {
  constructor(args: { serviceName: string; health: string | null; reason?: string | null }) {
    const reason = args.reason ?? null;
    super({
      serviceName: args.serviceName,
      health: args.health,
      reason,
      // The reason IS the message when there is one: it is what the deployment
      // shows, and "convergence failed (health=n/a)" told nobody anything.
      message:
        reason ??
        `swarm convergence failed for service ${args.serviceName} (health=${args.health ?? "n/a"})`,
    });
  }
}

/** The deployment row left pending/building before this build could claim or
 *  settle it: an operator cancelled it, the reconcile failed it, or another
 *  writer settled it. Not a build failure. The row already says what
 *  happened, so nothing marks it failed or notifies. */
export class DeploymentSupersededError extends TaggedError("DeploymentSupersededError")<{
  deploymentId: DeploymentId;
  step: string;
  message: string;
}>() {
  constructor(args: { deploymentId: DeploymentId; step: string }) {
    super({
      deploymentId: args.deploymentId,
      step: args.step,
      message: `deployment is no longer in flight (cancelled or settled elsewhere); stopped at "${args.step}"`,
    });
  }
}
