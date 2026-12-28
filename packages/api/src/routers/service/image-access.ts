/**
 * Hand a service's spec to the runtime, unless its registry would refuse the
 * image, and make a refused pull say what was refused.
 *
 * A node that may not read an image reports "unauthorized", after the rollout
 * has begun, without naming the login. Everything needed to say it properly is
 * known here before anything is touched: the image, and which login this deploy
 * pulls with.
 */
import type { PreviewId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { db } from "@otterdeploy/db";
import { deployment } from "@otterdeploy/db/schema";
import { idSchema } from "@otterdeploy/shared/id";
import { Result } from "better-result";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { SwarmServiceRuntime, SwarmServiceSpec } from "../../swarm";

import { isRegistryRefusal, registryRefusal } from "../../lib/registry-login";
import { isLocalImage } from "../../swarm/local-image-placement";
import { probeImage } from "../registry/image-probe";
import { parseImageRef } from "../registry/tag-parse";

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Images this service (or this preview of it) has run before. */
async function imagesRunBefore(
  spec: SwarmServiceSpec,
  previewId: PreviewId | undefined,
): Promise<Set<string>> {
  const resourceId = idSchema.resource.parse(spec.resourceId);
  const rows = await db
    .selectDistinct({ image: deployment.image })
    .from(deployment)
    .where(
      and(
        eq(deployment.resourceId, resourceId),
        previewId ? eq(deployment.previewId, previewId) : isNull(deployment.previewId),
        inArray(deployment.status, ["running", "superseded"]),
      ),
    );
  return new Set(rows.map((row) => row.image));
}

/** The refusal in full, for this spec's image and login. */
function refusalFor(spec: SwarmServiceSpec): string {
  return registryRefusal({
    host: parseImageRef(spec.image)?.host ?? "The registry",
    image: spec.image,
    login: spec.registryLogin ?? { kind: "anonymous" },
  });
}

/** The spec to roll out, or why the registry would not let it. */
type CheckedSpec = { spec: SwarmServiceSpec } | { refusal: string };

/**
 * Ask the registry for the image with the login the pull will use.
 *
 * Only a clear refusal counts, and only for an image this service has not run:
 * a node keeps the images it has, so a restart or a variable change still works
 * with one whose login has since expired, and must not start failing here.
 *
 * The GitHub App's login was nobody's choice, so when it is refused an image
 * that needs none, the pull goes without: ghcr.io turns a login it does not
 * like away from public images too.
 */
async function checkImage(spec: SwarmServiceSpec, before: Set<string>): Promise<CheckedSpec> {
  // Zero replicas (a pause) pull nothing, and must work whatever the registry says.
  if (spec.replicas === 0 || isLocalImage(spec.image) || before.has(spec.image)) return { spec };
  if ((await probeImage(spec.image, spec.registryAuth ?? null)) !== "refused") return { spec };
  if (spec.registryLogin?.kind === "github-app") {
    const withoutLogin = await probeImage(spec.image, null);
    if (withoutLogin === "readable") {
      return { spec: { ...spec, registryAuth: null, registryLogin: { kind: "anonymous" } } };
    }
  }
  return { refusal: refusalFor(spec) };
}

/** A runtime's failure, with the refusal spelled out when it was a pull. */
function explainPullFailure(spec: SwarmServiceSpec, message: string): string {
  if (isLocalImage(spec.image) || !isRegistryRefusal(message)) return message;
  return `${refusalFor(spec)} (${message})`;
}

export interface AppliedSpec {
  runtime: SwarmServiceRuntime;
  /** The runtime took the spec, whatever came of it. */
  reachedRuntime: boolean;
  /** What the runtime threw, for a caller that treats one error differently. */
  cause?: unknown;
}

/**
 * Check the image, then apply. Never throws: the runtime throws on any
 * Docker/Swarm infra error (no reachable manager, image pull failure, …), and
 * letting that escape would turn an operation whose DB write already succeeded
 * into a 500. It becomes an errored runtime instead, recoverable via a later
 * redeploy once the cause is gone.
 */
export async function applySpec(
  spec: SwarmServiceSpec,
  opts: {
    apply: (spec: SwarmServiceSpec) => Promise<SwarmServiceRuntime>;
    networkName: string;
    previewId?: PreviewId;
    log?: RequestLogger;
  },
): Promise<AppliedSpec> {
  const errored = (errorMessage: string, rolledBack: boolean): AppliedSpec => {
    opts.log?.set({ rolloutError: { service: spec.serviceName, reason: errorMessage } });
    return {
      reachedRuntime: false,
      runtime: {
        serviceId: null,
        serviceName: spec.serviceName,
        networkName: opts.networkName,
        status: "error",
        health: null,
        errorMessage,
        ...(rolledBack ? { rolledBack } : {}),
      },
    };
  };

  // A check that cannot be made never stops a deploy.
  const checked = await Result.tryPromise(async () => {
    const before = await imagesRunBefore(spec, opts.previewId);
    return { image: await checkImage(spec, before), hasRun: before.size > 0 };
  });
  // Nothing was touched, so a version that was serving still is.
  if (checked.isOk() && "refusal" in checked.value.image) {
    return errored(checked.value.image.refusal, checked.value.hasRun);
  }
  const toApply = checked.isOk() && "spec" in checked.value.image ? checked.value.image.spec : spec;

  const applied = await Result.tryPromise({
    try: () => opts.apply(toApply),
    catch: (cause) => ({ cause }),
  });
  if (applied.isErr()) {
    const { cause } = applied.error;
    return { ...errored(explainPullFailure(toApply, describe(cause)), false), cause };
  }
  const { errorMessage } = applied.value;
  return {
    reachedRuntime: true,
    runtime: errorMessage
      ? { ...applied.value, errorMessage: explainPullFailure(toApply, errorMessage) }
      : applied.value,
  };
}
