import type { DeploymentId, ProxyRouteId, ResourceId } from "@otterdeploy/shared/id";

import { TaggedError } from "better-result";

import { describeExports } from "../../lib/variables/describe-exports";

// ---------------------------------------------------------------------------
// Service lifecycle errors
// ---------------------------------------------------------------------------

export class ServiceNotFoundError extends TaggedError("ServiceNotFoundError")<{
  message: string;
  resourceId: ResourceId;
}>() {
  constructor(args: { resourceId: ResourceId }) {
    super({
      resourceId: args.resourceId,
      message: `service ${args.resourceId} not found`,
    });
  }
}

/** Redeploy pulls an image service's image again; a git service redeploys
 *  by building (service.build). */
export class NotImageSourcedError extends TaggedError("NotImageSourcedError")<{
  message: string;
  resourceId: ResourceId;
}>() {}

export class ServiceConflictError extends TaggedError("ServiceConflictError")<{
  message: string;
  name: string;
}>() {
  constructor(args: { name: string }) {
    super({
      name: args.name,
      message: `service "${args.name}" already exists in this project`,
    });
  }
}

export class NoHttpPortError extends TaggedError("NoHttpPortError")<{
  message: string;
  resourceId: ResourceId;
}>() {
  constructor(args: { resourceId: ResourceId }) {
    super({
      resourceId: args.resourceId,
      message: `service ${args.resourceId} has no HTTP port to expose`,
    });
  }
}

/**
 * Raised when enabling public exposure on a service that has no real domain.
 * The only host we could resolve is the throwaway `<slug>.<ip>.sslip.io`
 * fallback. Rather than silently publish the service on that URL, expose
 * refuses and hands back the host it *would* have minted so the UI can ask the
 * operator to explicitly opt in (re-calling with `allowGeneratedDomain`).
 */
export class NoPublicDomainError extends TaggedError("NoPublicDomainError")<{
  message: string;
  resourceId: ResourceId;
  generatedDomain: string;
}>() {
  constructor(args: { resourceId: ResourceId; generatedDomain: string }) {
    super({
      resourceId: args.resourceId,
      generatedDomain: args.generatedDomain,
      message: `service ${args.resourceId} has no domain; refusing to auto-expose on ${args.generatedDomain} without opt-in`,
    });
  }
}

export class ServiceInUseError extends TaggedError("ServiceInUseError")<{
  message: string;
  resourceId: ResourceId;
  referrers: ReadonlyArray<ResourceId>;
}>() {
  constructor(args: { resourceId: ResourceId; referrers: ReadonlyArray<ResourceId> }) {
    super({
      resourceId: args.resourceId,
      referrers: args.referrers,
      message: `service ${args.resourceId} is referenced by ${args.referrers.length} other service(s)`,
    });
  }
}

/**
 * The deployment a rollback targets can't be rolled back to. It's still
 * building/failed (no live image), or its image is a `pending:` placeholder
 * from a build that never produced an artifact.
 */
export class NotRollbackableError extends TaggedError("NotRollbackableError")<{
  message: string;
  resourceId: ResourceId;
}>() {
  constructor(args: { resourceId: ResourceId; reason: string }) {
    super({
      resourceId: args.resourceId,
      message: `deployment can't be rolled back to: ${args.reason}`,
    });
  }
}

/**
 * The rollback was recorded and the service re-pointed at the target image,
 * but the runtime did not end up running it (the roll errored, or another
 * roll of the same service was mid-flight and won). Its deployment row is
 * failed with the runtime's reason, which is where the operator reads it: the
 * message names that deployment rather than repeating daemon text (host
 * paths, socket names) to the caller. Retrying is safe.
 */
export class RollbackFailedError extends TaggedError("RollbackFailedError")<{
  message: string;
  resourceId: ResourceId;
  deploymentId: DeploymentId;
  reason: string;
}>() {
  constructor(args: { resourceId: ResourceId; deploymentId: DeploymentId; reason: string }) {
    super({
      resourceId: args.resourceId,
      deploymentId: args.deploymentId,
      reason: args.reason,
      message: `the rollback did not take: deployment ${args.deploymentId} failed (its log has the reason); retrying is safe`,
    });
  }
}

/**
 * Raised when creating a git-sourced service without a git repo binding on
 * the service itself (each service owns its own repo now). The wizard surfaces
 * this as "pick a repo for this service first". Registry/image are optional
 * (the builder falls back to a registry-less local build), so only the repo
 * gates creation.
 */
export class MissingServiceBuildBindingError extends TaggedError(
  "MissingServiceBuildBindingError",
)<{
  message: string;
  missing: ReadonlyArray<"gitRepoId">;
}>() {
  constructor(args: { missing: ReadonlyArray<"gitRepoId"> }) {
    super({
      missing: args.missing,
      message: `service is missing git repo binding: ${args.missing.join(", ")}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Custom-domain errors
// ---------------------------------------------------------------------------

/** A domain the operator tried to add/edit is already routed (globally
 *  unique across the install). Surfaced as 409. */
export class DomainConflictError extends TaggedError("DomainConflictError")<{
  message: string;
  domain: string;
}>() {
  constructor(args: { domain: string; netbird?: boolean }) {
    const message = args.netbird
      ? "Withdraw NetBird HTTPS first."
      : `domain "${args.domain}" is already in use`;
    super({ domain: args.domain, message });
  }
}

/** A domain was pointed at a container port the service doesn't publish.
 *  Routing to a port nothing listens on is a 502 with extra steps, so the
 *  choice is rejected rather than silently rewritten to the primary. */
export class UnknownPortError extends TaggedError("UnknownPortError")<{
  message: string;
  resourceId: ResourceId;
  port: number;
}>() {
  constructor(args: { resourceId: ResourceId; port: number }) {
    super({
      resourceId: args.resourceId,
      port: args.port,
      message: `service ${args.resourceId} does not publish port ${args.port}`,
    });
  }
}

/** The route the caller named doesn't exist (or belongs to another
 *  resource/org). Surfaced as 404, never leaks cross-tenant existence. */
export class DomainNotFoundError extends TaggedError("DomainNotFoundError")<{
  message: string;
  routeId: ProxyRouteId;
}>() {
  constructor(args: { routeId: ProxyRouteId }) {
    super({
      routeId: args.routeId,
      message: `domain route ${args.routeId} not found`,
    });
  }
}

// ---------------------------------------------------------------------------
// Variable reference errors (used by the resolver consumed by service env)
// ---------------------------------------------------------------------------

export class RefParseError extends TaggedError("RefParseError")<{
  message: string;
  key: string;
  position: number;
}>() {}

export class RefMissingResourceError extends TaggedError("RefMissingResourceError")<{
  message: string;
  refResourceName: string;
}>() {
  constructor(args: { refResourceName: string }) {
    super({
      refResourceName: args.refResourceName,
      message: `referenced resource "${args.refResourceName}" not found in this project`,
    });
  }
}

export class RefUnknownVarError extends TaggedError("RefUnknownVarError")<{
  message: string;
  refResourceName: string;
  refVarName: string;
}>() {
  /** `available`: names the resource does export, so the operator can pick one. */
  constructor(args: { refResourceName: string; refVarName: string; available: readonly string[] }) {
    super({
      refResourceName: args.refResourceName,
      refVarName: args.refVarName,
      message: `${args.refResourceName} does not export ${args.refVarName}. ${describeExports(args.available)}`,
    });
  }
}

/**
 * A reference walked back into a resource already being resolved.
 *
 * `chain` is the DFS path in the words the operator wrote in the template —
 * `postiz-app`, `stack.db` — never resource ids. It used to be ids, so the
 * commonest case rendered as
 * `variable reference cycle: res_j1hiws15… -> res_j1hiws15…`: the same opaque
 * string twice, naming neither the resource nor the variable. A self-reference
 * gets its own sentence, because "a -> a" is a worse way of saying "this reads
 * itself" and the way out (the computed exports) is worth naming.
 */
export class RefCycleError extends TaggedError("RefCycleError")<{
  message: string;
  chain: ReadonlyArray<string>;
}>() {
  constructor(args: { chain: ReadonlyArray<string>; varName?: string }) {
    const variable = args.varName ?? "that variable";
    const isSelf = args.chain.length === 2 && args.chain[0] === args.chain[1];
    super({
      chain: args.chain,
      message: isSelf
        ? `${args.chain[0]} reads its own ${variable}: a service cannot reference its own env bag. Only HOST, PORT, URL, DOMAIN, PUBLIC_URL and DOMAINS can be read from the service itself.`
        : `variable reference cycle reading ${variable}: ${args.chain.join(" -> ")}`,
    });
  }
}

/**
 * A `${{vault.<provider>.<ref>}}` reference could not be resolved at deploy
 * time: unknown provider name, provider API failure, or a ref the provider
 * doesn't hold. `detail` is operator-actionable and never contains the secret
 * value or the stored credential.
 *
 * `unavailable` splits the two kinds of failure for the caller:
 * false = the reference itself is wrong (no such provider, a ref the provider
 * does not hold), which the operator fixes by editing it; true = the provider
 * could not be asked (its API or our stored credential failed).
 */
export class VaultResolveError extends TaggedError("VaultResolveError")<{
  message: string;
  providerName: string;
  ref: string;
  detail: string;
  unavailable: boolean;
}>() {
  constructor(args: { providerName: string; ref: string; detail: string; unavailable?: boolean }) {
    super({
      providerName: args.providerName,
      ref: args.ref,
      detail: args.detail,
      unavailable: args.unavailable ?? false,
      message: `vault reference \${{vault.${args.providerName}.${args.ref}}} failed: ${args.detail}`,
    });
  }
}

/**
 * A value saved on a service reads that SAME service's env bag
 * (`${{stack.postiz.JWT_SECRET}}` on the `postiz` child). The resolver would
 * reject it at deploy time as a cycle; this is the same fact, caught at the
 * write and said in words. Computed exports (HOST/PORT/URL/...) are exempt
 * and never raise it.
 */
export class RefSelfReferenceError extends TaggedError("RefSelfReferenceError")<{
  message: string;
  key: string;
  raw: string;
}>() {
  constructor(args: { key: string; raw: string }) {
    super({
      key: args.key,
      raw: args.raw,
      message: `${args.key} reads ${args.raw}, which is this service's own variable: a service cannot reference its own env bag. Paste the value itself, or move it to a project variable and reference that.`,
    });
  }
}

/**
 * The env write landed; rolling the container did not.
 *
 * A compose child's swarm service is owned by its stack's reconcile, so an env
 * change is applied by redeploying the STACK. When that fails the value IS
 * saved and the running container still holds the old one — the two halves
 * have to be said separately, or the operator reads a failure as "nothing
 * happened" and retries a write that already succeeded.
 */
export class StackRollFailedError extends TaggedError("StackRollFailedError")<{
  message: string;
  stackResourceId: string;
}>() {
  constructor(args: { stackResourceId: string; detail: string }) {
    super({
      stackResourceId: args.stackResourceId,
      message: `Saved, but rolling the stack to pick it up failed: ${args.detail}. The container is still running the previous value; redeploy the stack to retry.`,
    });
  }
}

export type ResolveError =
  | RefParseError
  | RefMissingResourceError
  | RefUnknownVarError
  | RefCycleError
  | VaultResolveError;

/**
 * A move was refused because the service has node-local volumes that will not
 * follow it. Not a failure so much as a question: the caller can retry with
 * `acknowledgeVolumeLoss` once the operator has seen which mounts are at stake.
 */
export class PlacementVolumeLossError extends TaggedError("PlacementVolumeLossError")<{
  message: string;
  resourceId: ResourceId;
  mounts: string[];
}>() {
  constructor(args: { resourceId: ResourceId; mounts: string[] }) {
    super({
      resourceId: args.resourceId,
      mounts: args.mounts,
      message:
        `moving this service leaves ${args.mounts.length} volume mount(s) behind ` +
        `(${args.mounts.join(", ")}); it will start with empty volume(s) on the new node`,
    });
  }
}

/**
 * The server picked as a service's builder can't serve that role: it isn't
 * marked as a build server, it's gone, or assigning it would produce an image
 * the run nodes can't pull (no registry). Carries the operator-facing reason
 * so the handler can surface it verbatim instead of inventing one.
 */
export class BuildServerInvalidError extends TaggedError("BuildServerInvalidError")<{
  message: string;
}>() {}
