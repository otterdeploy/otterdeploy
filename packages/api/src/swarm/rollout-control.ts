/**
 * What keeps a rollout from undoing something newer. A leaf module: both
 * runtimes and the service router use it.
 */
import { TaggedError } from "better-result";

/** The service's saved config changed after this spec was built from it, so
 *  writing the spec would put an older version back. Nothing was written. */
export class OutdatedSpecError extends TaggedError("OutdatedSpecError")<{ message: string }>() {
  constructor(serviceName: string) {
    super({ message: `${serviceName} changed while its rollout was being prepared` });
  }
}

/** Why a rollout was told to stop: a newer pause or resume took over. */
export class RollOvertakenError extends TaggedError("RollOvertakenError")<{ message: string }>() {
  constructor() {
    super({ message: "a newer pause or resume of this service took over" });
  }
}

/** How a rollout stays in step with whoever asked for it. */
export interface RolloutControl {
  /** Fires when nobody waits for this rollout any more: a newer action took
   *  over, or the request ran out of time. The driver stops waiting, writes
   *  nothing more, and reports what is running. */
  signal?: AbortSignal;
  /** Asked right before the write; true throws {@link OutdatedSpecError}. */
  outdated?: () => Promise<boolean>;
}

/** `work`, unless a newer action takes over first: then this rejects at once
 *  and `work` is left to finish by itself. For a wait that cannot be cancelled
 *  and changes nothing that runs (an image pull). */
export async function unlessOvertaken<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  let onAbort = () => {};
  const overtaken = new Promise<never>((_, reject) => {
    onAbort = () => {
      if (signal.reason instanceof RollOvertakenError) reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort);
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([work, overtaken]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
