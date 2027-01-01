/**
 * How a build logs in to clone its source: nothing for a public repository, a
 * freshly minted installation token for GitHub, the connection's access token
 * for GitLab. Shared by service builds (pipeline-source.ts) and compose builds
 * (compose-source.ts).
 */
import type { GitAccess } from "@otterdeploy/api/git/git-access";

import { gitlabGitAccess } from "@otterdeploy/api/git/gitlab-clone";
import { isGitlabInstallation } from "@otterdeploy/api/git/gitlab-ids";
import { Result } from "better-result";

import { BuildStepError } from "./errors";
import { mintInstallationToken, resolveBindingKind } from "./pipeline-steps";

/** How the repository is bound, which decides the advice a failed clone gives. */
export type BindingKind = "github_app" | "gitlab" | "public_url";

export interface CloneLogin {
  /** GitHub: put in the clone URL. Empty when there is none. */
  installationToken: string;
  /** GitLab: handed to git through its environment. */
  access?: GitAccess;
  bindingKind: BindingKind;
}

export async function resolveCloneLogin(
  /** GitHub's installation id, a GitLab connection's `gitlab:` key, or null. */
  installationId: string | null,
  isPrivate: boolean,
): Promise<Result<CloneLogin, BuildStepError>> {
  if (isGitlabInstallation(installationId)) {
    const access = await gitlabGitAccess(installationId);
    return access
      .map((value): CloneLogin => ({
        installationToken: "",
        access: value,
        bindingKind: "gitlab",
      }))
      .mapError((cause) => new BuildStepError({ step: "token", cause }));
  }
  const token = await mintInstallationToken(installationId);
  return token.map((installationToken) => ({
    installationToken,
    bindingKind: resolveBindingKind(installationId, isPrivate),
  }));
}
