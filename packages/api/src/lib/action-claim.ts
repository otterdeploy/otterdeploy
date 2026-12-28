/**
 * One press of a button, once. The caller names the press (`actionId`), so a
 * request that a browser, a proxy or a client sends a second time, because it
 * never got its answer, is known by its id and changes nothing, however late.
 */
import { claimRequest, releaseRequest } from "@otterdeploy/db/request-claim";
import { Result } from "better-result";

/** How long a repeat is still recognized. */
const REPEAT_WINDOW_S = 24 * 60 * 60;

export interface ActionClaim {
  /** This request was handled before (or is being handled). */
  repeated: boolean;
  /** Nothing happened after all, so sending it again is no repeat. */
  release: () => Promise<void>;
}

/** Without an id nothing can be recognized, and every request is a new one. */
export async function claimAction(
  action: string,
  targetId: string,
  actionId: string | undefined,
): Promise<ActionClaim> {
  if (!actionId) return { repeated: false, release: async () => {} };
  const key = `${action}:${targetId}:${actionId}`;
  return {
    repeated: !(await claimRequest(key, REPEAT_WINDOW_S)),
    release: async () => {
      await Result.tryPromise(() => releaseRequest(key));
    },
  };
}
