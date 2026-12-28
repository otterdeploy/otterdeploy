/**
 * GitHub's comparison of two commits: is one an ancestor of the other, and
 * which files changed between them.
 */
import { Result } from "better-result";
import * as z from "zod";

import {
  apiBudgetSpent,
  configuredGithubToken,
  noteGithubResponse,
  noteGithubUnreachable,
  publicReadClass,
} from "./github-api-budget";
import { apiBaseUrlForHost, getInstallationToken, ghFetch } from "./github-app";

const compareSchema = z.object({
  status: z.enum(["ahead", "behind", "diverged", "identical"]),
  files: z
    .array(z.object({ filename: z.string(), previous_filename: z.string().optional() }))
    .optional(),
});

/** GitHub lists at most this many files, and says nothing when it stops. */
const MAX_FILES = 300;

interface GithubComparison {
  /** Where `head` is relative to `base`. `ahead`: base is an ancestor of it. */
  status: z.infer<typeof compareSchema>["status"];
  /** Paths changed from `base` to `head`, or null when the list may be cut. */
  files: string[] | null;
}

/**
 * Compare `base` with `head` (commit ids or branch names). Ok(null) when
 * GitHub does not know one of them; an error when it could not be asked.
 */
export async function compareCommits(input: {
  installationId: string | null;
  owner: string;
  repo: string;
  base: string;
  head: string;
}): Promise<Result<GithubComparison | null, string>> {
  const { installationId, owner, repo, base, head } = input;
  // A public repo is read without an installation, on a small shared budget.
  const budget = installationId ? null : publicReadClass();
  if (budget && apiBudgetSpent(budget)) {
    return Result.err("GitHub's request limit is used up for now");
  }
  const sent = await Result.tryPromise({
    try: async () => {
      const token = installationId
        ? (await getInstallationToken(installationId)).token
        : configuredGithubToken();
      return ghFetch(
        `${apiBaseUrlForHost("github.com")}/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
        {
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        },
      );
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  if (sent.isErr()) {
    if (budget) noteGithubUnreachable(budget);
    return Result.err(sent.error);
  }
  const res = sent.value;
  if (!res.ok) {
    if (budget) noteGithubResponse(budget, res, await res.text());
    if (res.status === 404 || res.status === 422) return Result.ok(null);
    return Result.err(`GitHub answered ${res.status}`);
  }
  if (budget) noteGithubResponse(budget, res);
  const parsed = await Result.tryPromise({
    try: async () => compareSchema.parse(await res.json()),
    catch: () => "GitHub sent an answer that could not be read",
  });
  return parsed.map(({ status, files }) => ({
    status,
    files:
      files && files.length < MAX_FILES
        ? files.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])])
        : null,
  }));
}
