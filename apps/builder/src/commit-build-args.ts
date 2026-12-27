/**
 * The commit being built, as Dockerfile build args.
 *
 * A Dockerfile that stamps its image with the commit (a version endpoint, a
 * release name for error tracking) has no other way to learn it: `.git` is
 * usually in `.dockerignore`, and the service's variables do not reach a
 * Dockerfile build. Two names carry the same full commit id:
 *
 *   - `OTTERDEPLOY_GIT_COMMIT_SHA`: the platform's own name, under the prefix
 *     its other metadata uses.
 *   - `SOURCE_COMMIT`: Coolify's name, so a Dockerfile written for it builds
 *     here unchanged.
 *
 * Only names the Dockerfile DECLARES are passed. The value changes on every
 * push, and BuildKit reruns each RUN after an `ARG` whose value changed, so
 * the cost has to stay with the Dockerfiles that asked for it.
 */

import { joinInstructions } from "@otterdeploy/shared/dockerfile";

export const COMMIT_BUILD_ARGS = ["OTTERDEPLOY_GIT_COMMIT_SHA", "SOURCE_COMMIT"] as const;

/** A full commit id: SHA-1, or SHA-256 in a sha256 repository. */
const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * Every name the Dockerfile declares with `ARG`, in any stage and before the
 * first `FROM`. One instruction may declare several (`ARG A B=1`).
 *
 * Text that only looks like an `ARG` (a line in a heredoc body) can add a name
 * here. That is harmless: BuildKit ignores a build arg nothing declares.
 */
export function declaredBuildArgs(dockerfile: string): Set<string> {
  const names = new Set<string>();
  for (const instruction of joinInstructions(dockerfile)) {
    const args = /^ARG\s+(.*)$/i.exec(instruction)?.[1];
    if (args === undefined) continue;
    for (const token of args.split(/\s+/)) {
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(token)?.[0];
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * `configured` plus the commit args this Dockerfile declares. A configured
 * value always wins, an empty one included: it was typed for this service.
 *
 * `commitSha` is null for a source that is not a commit (an upload, an inline
 * stack); nothing is added then, nor for anything but a full commit id.
 */
export function withCommitBuildArgs(opts: {
  dockerfile: string;
  commitSha: string | null;
  configured: Record<string, string>;
}): Record<string, string> {
  const { commitSha } = opts;
  if (commitSha === null || !FULL_COMMIT_ID.test(commitSha)) return opts.configured;
  const declared = declaredBuildArgs(opts.dockerfile);
  const commitArgs = Object.fromEntries(
    COMMIT_BUILD_ARGS.filter((name) => declared.has(name)).map((name) => [name, commitSha]),
  );
  return { ...commitArgs, ...opts.configured };
}
