/**
 * One roll of a given service at a time, in this process.
 *
 * A service's rollout now runs off the request (./rollout.ts), so the request
 * paths that roll a service inline (a domain add, an env write) can land while
 * its background rollout is still gating. Two rolls of one service at once race
 * on the same runtime objects: the plain-Docker driver's candidate and parked
 * containers (`<name>--next`, `<name>--prev`), swarm's update version. So every
 * roll of a service waits for the one before it; each reads the service's
 * record when its turn comes, so the last one rolls the latest saved config.
 *
 * Waiting your turn is wrong for a pause, a resume or a stack's redeploy: a
 * rollout can gate for 20 minutes, and its verdict no longer matters. Such a
 * roll overtakes: every earlier one is told to stop waiting and leave things as
 * they are. A stack's deploys line up the same way, under a key of their own.
 *
 * In-process is enough for the order: the API and the `service.rollout` worker
 * run in the one control-plane process (apps/server). The builder rolls from
 * its own, which is why the drivers also check what they are about to replace
 * (RolloutControl.outdated, swarm/update-watch.ts).
 */
import { Result } from "better-result";

import { RollOvertakenError } from "../../swarm/rollout-control";

interface Line {
  tail: Promise<unknown>;
  /** One per roll that is running or still queued. */
  waiting: Set<AbortController>;
}

const lines = new Map<string, Line>();

/** Run `roll` once every earlier roll under `key` has finished. With
 *  `overtake`, those are told to stop waiting first. `roll` gets the signal
 *  that tells it the same. */
export async function serializeRoll<T>(
  key: string,
  roll: (overtaken: AbortSignal) => Promise<T>,
  opts: { overtake?: boolean } = {},
): Promise<T> {
  const line = lines.get(key) ?? { tail: Promise.resolve(), waiting: new Set() };
  lines.set(key, line);
  if (opts.overtake) {
    for (const earlier of line.waiting) earlier.abort(new RollOvertakenError());
  }
  const mine = new AbortController();
  line.waiting.add(mine);
  const run = line.tail.then(() => roll(mine.signal));
  // The queue's tail never rejects: a failed roll must not block the next.
  line.tail = Result.tryPromise(() => run);
  try {
    return await run;
  } finally {
    line.waiting.delete(mine);
    if (line.waiting.size === 0) lines.delete(key);
  }
}

/** The lock key for a compose stack's deploys. */
export function stackKey(stackResourceId: string): string {
  return `stack:${stackResourceId}`;
}

/** The lock key for a service's base roll, or one PR preview's. */
export function rollKey(resourceId: string, previewId?: string | null): string {
  return previewId ? `${resourceId}:${previewId}` : resourceId;
}
