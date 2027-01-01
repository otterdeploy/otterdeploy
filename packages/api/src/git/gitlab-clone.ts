/** The login for a clone from a connected GitLab, from its stored connection. */
import { Result } from "better-result";

import { type GitAccess, gitAccessFor } from "./git-access";
import { approvedGitAddress, type GitlabError } from "./gitlab-api";
import { loadGitlabConnection } from "./gitlab-connection";

export async function gitlabGitAccess(
  installationId: string,
): Promise<Result<GitAccess, GitlabError>> {
  return Result.gen(async function* () {
    const connection = yield* await loadGitlabConnection(installationId);
    const address = yield* await approvedGitAddress(connection);
    return Result.ok(gitAccessFor(connection, address));
  });
}
