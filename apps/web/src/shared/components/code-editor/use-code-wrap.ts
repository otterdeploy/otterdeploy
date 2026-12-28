/**
 * Whether code editors wrap long lines. One preference for all of them,
 * remembered on this device; on until someone turns it off, so a long line is
 * never cut off at the edge of the panel by default.
 */
import { useSyncExternalStore } from "react";

import { Result } from "better-result";

const STORAGE_KEY = "otterdeploy.code.wrap";

const listeners = new Set<() => void>();

const readStored = (): boolean =>
  Result.try(() => window.localStorage.getItem(STORAGE_KEY) !== "0").unwrapOr(true);

let wrap = typeof window === "undefined" ? true : readStored();

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

function toggle(): void {
  wrap = !wrap;
  // Storage denied: the choice lasts for this session only.
  Result.try(() => window.localStorage.setItem(STORAGE_KEY, wrap ? "1" : "0"));
  for (const listener of listeners) listener();
}

export function useCodeWrap(): { wrap: boolean; toggle: () => void } {
  const current = useSyncExternalStore(
    subscribe,
    () => wrap,
    () => true,
  );
  return { wrap: current, toggle };
}
