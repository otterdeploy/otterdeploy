/**
 * Pause / resume a service: an operator-facing "stop without losing
 * anything" primitive.
 *
 * Pause remembers the desired replica count in `pausedReplicas`, scales the
 * service to 0 (the runtime drivers honor replicas:0 by removing the running
 * container), and leaves config / env / routes / volumes untouched. Resume
 * restores the remembered count and clears the marker, so the UI can tell
 * "paused" apart from "an operator scaled this to zero on purpose".
 *
 * Both are idempotent: pausing a paused service (or resuming a non-paused
 * one) returns the current view without touching the runtime.
 *
 * The last one asked for wins. Each takes over from any rollout still waiting
 * for its verdict (./roll-lock.ts), and a request that arrives a second time (a
 * browser or a proxy resending one whose answer it never got) is recognized by
 * its `actionId` and changes nothing, however late it is: a pause resent after
 * a resume would otherwise stop the service again.
 */
import type { RequestLogger } from "evlog";

import { claimRequest, releaseRequest } from "@otterdeploy/db/request-claim";
import { Result } from "better-result";

import type { ProjectNotFoundError } from "../project/errors";

import { loadResource } from "./context";
import { type ResolveError, ServiceNotFoundError } from "./errors";
import { getService } from "./handlers";
import { type ResourceRef } from "./inputs";
import { markServicePaused, markServiceResumed, type ServiceResourceRow } from "./queries";
import { redeployOne } from "./redeploy";
import { type ServiceView } from "./views";

type NotFound = ProjectNotFoundError | ServiceNotFoundError;

export interface RunStateAction extends ResourceRef {
  /** The caller's id for this one press of the button. */
  actionId?: string;
}

/** Answer before the procedure deadline (120 s, authz/procedure-timeout.ts)
 *  does, so the caller reads what runs instead of a timeout. A service that
 *  needs longer keeps starting, and its live status says how that goes. */
const ANSWER_WITHIN_MS = 90_000;

/** How long a repeat of a request is still recognized. */
const REPEAT_WINDOW_S = 24 * 60 * 60;

export function pauseService(
  input: RunStateAction,
  log: RequestLogger,
): Promise<Result<ServiceView, NotFound | ResolveError>> {
  return changeRunState("pause", input, markServicePaused, log);
}

export function resumeService(
  input: RunStateAction,
  log: RequestLogger,
): Promise<Result<ServiceView, NotFound | ResolveError>> {
  return changeRunState("resume", input, markServiceResumed, log);
}

async function changeRunState(
  action: "pause" | "resume",
  input: RunStateAction,
  save: (resourceId: ResourceRef["resourceId"]) => Promise<ServiceResourceRow | undefined>,
  log: RequestLogger,
): Promise<Result<ServiceView, NotFound | ResolveError>> {
  const ctx = await loadResource(input);
  if (ctx.isErr()) return Result.err(ctx.error);

  const claim = input.actionId ? `service-${action}:${input.resourceId}:${input.actionId}` : null;
  if (claim && !(await claimRequest(claim, REPEAT_WINDOW_S))) {
    log.set({ [action]: { service: ctx.value.record.service.serviceName, repeated: true } });
    return getService(input);
  }

  const saved = await Result.tryPromise(() => save(input.resourceId));
  if (saved.isErr()) {
    // Nothing happened, so sending it again must not read as a repeat.
    if (claim) await Result.tryPromise(() => releaseRequest(claim));
    throw saved.error;
  }
  // Already paused (or running), nothing to do.
  if (!saved.value) return getService(input);
  log.set({ [action]: { service: saved.value.serviceName, replicas: saved.value.replicas } });

  // No dependent fan-out: neither changes an env value, so services that
  // reference this one keep their resolved config (their requests will fail
  // until resume: that's the point of pausing).
  const { projectId, resourceId } = input;
  const rolled = await redeployOne(projectId, resourceId, ctx.value.project.slug, log, {
    overtake: true,
    waitMs: ANSWER_WITHIN_MS,
  });
  if (rolled.isErr()) return Result.err(rolled.error);

  return getService(input);
}
