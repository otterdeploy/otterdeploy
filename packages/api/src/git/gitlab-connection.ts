/**
 * From a stored GitLab connection to one that can be used: looks the row up
 * and decrypts its token, for the length of one operation.
 */
import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider } from "@otterdeploy/db/schema";
import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { decryptForDomain } from "../lib/crypto";
import { type GitlabConnection, GitlabError } from "./gitlab-api";

/** `installationId` is the `gitlab:` key (./gitlab-ids.ts), not the row id. */
export async function loadGitlabConnection(
  installationId: string,
): Promise<Result<GitlabConnection, GitlabError>> {
  const [row] = await db
    .select({
      host: gitProvider.host,
      allowPrivateAddress: gitProvider.allowPrivateAddress,
      token: gitInstallation.accessTokenCiphertext,
      revokedAt: gitInstallation.revokedAt,
    })
    .from(gitInstallation)
    .innerJoin(gitProvider, eq(gitProvider.id, gitInstallation.providerId))
    .where(and(eq(gitInstallation.installationId, installationId), eq(gitProvider.kind, "gitlab")))
    .limit(1);
  if (!row?.token || row.revokedAt) {
    return Result.err(
      new GitlabError(
        "token",
        "This repository's GitLab connection was removed. Connect GitLab again in Workspace → Git providers.",
      ),
    );
  }
  const { host, allowPrivateAddress, token: blob } = row;
  const token = await Result.tryPromise({
    try: () => decryptForDomain(blob, "git-secrets"),
    catch: () =>
      new GitlabError(
        "token",
        "The stored GitLab access token could not be decrypted. Replace it in Workspace → Git providers.",
      ),
  });
  return token.map((value) => ({ host, allowPrivateAddress, token: value }));
}
