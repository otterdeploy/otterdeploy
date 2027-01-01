/**
 * Is a GitLab access token good enough to build with, and what does it reach?
 * Asked before a token is stored and on every sync.
 */
import { Result } from "better-result";
import * as z from "zod";

import {
  type GitlabConnection,
  GitlabError,
  gitlabGet,
  gitlabList,
  NEEDED_SCOPES,
} from "./gitlab-api";

const tokenSchema = z.object({
  scopes: z.array(z.string()),
  expires_at: z.string().nullish(),
});

/** `api` includes both; write access includes read access. */
const READS_API = ["read_api", "api"];
const READS_REPOSITORY = ["read_repository", "write_repository", "api"];

interface CheckedToken {
  expiresOn: string | null;
}

async function checkToken(
  connection: GitlabConnection,
): Promise<Result<CheckedToken, GitlabError>> {
  const self = await gitlabGet(connection, "/personal_access_tokens/self", tokenSchema);
  // A GitLab too old for this endpoint: the project list decides instead.
  if (self.isErr()) {
    return self.error.reason === "missing"
      ? Result.ok({ expiresOn: null })
      : Result.err(self.error);
  }
  const { scopes, expires_at: expiresOn } = self.value.data;
  const has = (wanted: string[]) => wanted.some((scope) => scopes.includes(scope));
  if (!has(READS_API) || !has(READS_REPOSITORY)) {
    return Result.err(
      new GitlabError(
        "token",
        `This access token only has ${scopes.join(", ") || "no scopes"}. ${NEEDED_SCOPES}`,
      ),
    );
  }
  return Result.ok({ expiresOn: expiresOn ?? null });
}

const projectSchema = z.object({
  id: z.number().int(),
  path_with_namespace: z.string().regex(/^[\w.-]+(?:\/[\w.-]+)+$/),
  default_branch: z.string().nullish(),
  visibility: z.string().optional(),
});
type Project = z.infer<typeof projectSchema>;

/** The projects the token can read code of: GitLab gives that to Reporters
 *  (20) and up. */
async function readableProjects(
  connection: GitlabConnection,
): Promise<Result<Project[], GitlabError>> {
  const projects = await gitlabList(
    connection,
    "/projects?membership=true&min_access_level=20&archived=false&order_by=id",
    projectSchema,
  );
  if (projects.isOk() && projects.value.length === 0) {
    return Result.err(
      new GitlabError(
        "token",
        "This access token reaches no repository. Create it with the role Reporter or higher.",
      ),
    );
  }
  return projects;
}

export interface TokenReach {
  expiresOn: string | null;
  projects: Project[];
}

export async function inspectToken(
  connection: GitlabConnection,
): Promise<Result<TokenReach, GitlabError>> {
  return Result.gen(async function* () {
    const { expiresOn } = yield* await checkToken(connection);
    const projects = yield* await readableProjects(connection);
    return Result.ok({ expiresOn, projects });
  });
}
