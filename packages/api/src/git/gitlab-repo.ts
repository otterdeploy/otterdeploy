/**
 * What a build and a reported push need to know about a GitLab project: the
 * head of a branch, whether one commit is an ancestor of another, and which
 * files changed. The GitLab half of ./repo-host.ts.
 *
 * `project` is the full path (`group/…/name`); GitLab takes it, encoded,
 * wherever it takes a project id.
 */
import { Result } from "better-result";
import * as z from "zod";

import type { BranchHead } from "./github-app-repos";

import { type GitlabConnection, GitlabError, gitlabGet } from "./gitlab-api";
import { loadGitlabConnection } from "./gitlab-connection";

const FULL_SHA = /^[0-9a-f]{40}$/;

const commitSchema = z.object({
  id: z.string().regex(FULL_SHA),
  message: z.string().nullish(),
  author_name: z.string().nullish(),
});

const repository = (project: string) => `/projects/${encodeURIComponent(project)}/repository`;

/** GitLab keeps avatars per account, not per commit, so there is none here. */
const toHead = (commit: z.infer<typeof commitSchema>): BranchHead => ({
  sha: commit.id,
  message: commit.message ?? null,
  authorName: commit.author_name ?? null,
  authorAvatar: null,
});

async function commitNamed(
  connection: GitlabConnection,
  project: string,
  ref: string,
): Promise<Result<BranchHead, GitlabError>> {
  // The branch first: `commits/<name>` would prefer a tag of the same name.
  if (!FULL_SHA.test(ref)) {
    const branch = await gitlabGet(
      connection,
      `${repository(project)}/branches/${encodeURIComponent(ref)}`,
      z.object({ commit: commitSchema }),
    );
    if (branch.isOk()) return Result.ok(toHead(branch.value.data.commit));
    if (branch.error.reason !== "missing") return Result.err(branch.error);
  }
  const commit = await gitlabGet(
    connection,
    `${repository(project)}/commits/${encodeURIComponent(ref)}`,
    commitSchema,
  );
  return commit.map(({ data }) => toHead(data));
}

/** The commit a branch, a tag or a full commit id names. */
export async function gitlabBranchHead(
  installationId: string,
  project: string,
  ref: string,
): Promise<Result<BranchHead, GitlabError>> {
  return Result.gen(async function* () {
    const connection = yield* await loadGitlabConnection(installationId);
    const head = yield* (await commitNamed(connection, project, ref)).mapError((error) =>
      error.reason === "missing"
        ? new GitlabError(
            "missing",
            `GitLab has no branch ${ref} in ${project}, or the access token cannot see it.`,
          )
        : error,
    );
    return Result.ok(head);
  });
}

type Relation = "ahead" | "behind" | "diverged" | "identical";

/** Where `head` is relative to `base`. Null when GitLab does not know one of
 *  them, or they share no history. */
export async function gitlabRelation(
  installationId: string,
  project: string,
  base: string,
  head: string,
): Promise<Result<Relation | null, GitlabError>> {
  const connection = await loadGitlabConnection(installationId);
  if (connection.isErr()) return Result.err(connection.error);
  const refs = [base, head].map((ref) => `refs[]=${encodeURIComponent(ref)}`).join("&");
  const shared = await gitlabGet(
    connection.value,
    `${repository(project)}/merge_base?${refs}`,
    z.object({ id: z.string() }),
  );
  if (shared.isErr()) {
    return shared.error.reason === "missing" ? Result.ok(null) : Result.err(shared.error);
  }
  const { id } = shared.value.data;
  if (base === head) return Result.ok("identical");
  return Result.ok(id === base ? "ahead" : id === head ? "behind" : "diverged");
}

const diffSchema = z.object({
  compare_timeout: z.boolean().optional(),
  diffs: z.array(z.object({ old_path: z.string(), new_path: z.string() })),
});

/** A list this long may have been cut by the instance's diff limits. */
const MAX_FILES = 1000;

/** Paths that differ between two commits, or null when that is not certain. */
export async function gitlabChangedFiles(
  installationId: string,
  project: string,
  from: string,
  to: string,
): Promise<string[] | null> {
  const connection = await loadGitlabConnection(installationId);
  if (connection.isErr()) return null;
  const compared = await gitlabGet(
    connection.value,
    `${repository(project)}/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&straight=true`,
    diffSchema,
  );
  if (compared.isErr()) return null;
  const { compare_timeout: timedOut, diffs } = compared.value.data;
  if (timedOut || diffs.length >= MAX_FILES) return null;
  return [...new Set(diffs.flatMap((diff) => [diff.new_path, diff.old_path]))];
}
