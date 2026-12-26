import type { RequestLogger } from "evlog";

/** A request logger that records nothing, for tests of code that is handed one. */
export const silentLog: RequestLogger = {
  set: () => undefined,
  setLevel: () => undefined,
  discard: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  emit: () => null,
  getContext: () => ({}),
};
