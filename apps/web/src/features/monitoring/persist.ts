/**
 * Report the outcome of an optimistic write or a direct call in a toast.
 *
 * One helper so no monitoring surface grows its own `.then().catch()` chain
 * (CLAUDE.md: a promise `.catch` is a raw catch). The failure message is the
 * server's typed message when there is one, so a 409 reads as "changed since
 * you loaded it", not as "request failed".
 */
import { Result } from "better-result";
import { toast } from "sonner";

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export async function report(
  work: Promise<unknown>,
  messages: { success?: string; failure: string },
): Promise<boolean> {
  const done = await Result.tryPromise({
    try: () => work,
    catch: (error) => errorMessage(error, messages.failure),
  });
  if (done.isErr()) {
    toast.error(done.error);
    return false;
  }
  if (messages.success) toast.success(messages.success);
  return true;
}

/** Run a write and keep its failure as the message the operator should read. */
export function attempt(work: () => Promise<unknown>, failure: string) {
  return Result.tryPromise({ try: work, catch: (error) => errorMessage(error, failure) });
}
