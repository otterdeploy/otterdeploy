/**
 * Reading the picked repositories into findings, through the procedures the
 * new-resource wizard already uses (`git.inspectRepo`, `git.inspectEnv`,
 * `git.listBranches`). Each repository is read on its own so one failure (a
 * rate limit, a repo the App lost access to) leaves the rest usable and shows
 * as that repo's own error.
 */
import { Result } from "better-result";

import { client } from "@/shared/server/orpc";

import {
  deployablePackages,
  isRunnable,
  toAppFinding,
  type AppFinding,
  type InspectRepo,
  type RepoFinding,
} from "./model";

export type RepoReadStatus = "waiting" | "reading" | "read" | "failed";

const messageOf = (cause: unknown) =>
  cause instanceof Error && cause.message ? cause.message : "Could not read this repository";

async function readApp(gitRepoId: string, inspect: InspectRepo): Promise<AppFinding> {
  const env = await Result.tryPromise(() =>
    client.git.inspectEnv({ gitRepoId, path: inspect.path }),
  );
  return toAppFinding(inspect, env.isOk() ? env.value : null);
}

export async function readRepo(gitRepoId: string): Promise<RepoFinding> {
  const failed = (fullName: string, error: string): RepoFinding => ({
    id: gitRepoId,
    fullName,
    defaultBranch: null,
    monorepo: null,
    apps: [],
    committedEnv: null,
    error,
  });

  const root = await Result.tryPromise(() => client.git.inspectRepo({ gitRepoId, path: "" }));
  if (root.isErr()) return failed(gitRepoId, messageOf(root.error));
  const [branches, rootEnv, repo] = await Promise.all([
    Result.tryPromise(() => client.git.listBranches({ gitRepoId })),
    Result.tryPromise(() => client.git.inspectEnv({ gitRepoId, path: "" })),
    Result.tryPromise(() => client.git.getRepo({ gitRepoId })),
  ]);

  const apps: AppFinding[] = [];
  if (root.value.monorepo && root.value.monorepoPackages.length > 0) {
    const inspected = await Promise.all(
      deployablePackages(root.value.monorepoPackages).map((path) =>
        Result.tryPromise(() => client.git.inspectRepo({ gitRepoId, path })),
      ),
    );
    for (const pkg of inspected) {
      if (pkg.isOk() && isRunnable(pkg.value)) apps.push(await readApp(gitRepoId, pkg.value));
    }
  }
  // A single-app repo, or a workspace with nothing runnable found: the root.
  if (apps.length === 0) {
    apps.push(toAppFinding(root.value, rootEnv.isOk() ? rootEnv.value : null));
  }

  return {
    id: gitRepoId,
    // The name the manifest uses, which has the host in it for GitLab.
    fullName: repo.isOk() ? repo.value.ref : root.value.fullName,
    defaultBranch: branches.isOk() ? branches.value.defaultBranch : null,
    monorepo: apps.length > 1 || apps[0]?.path !== "" ? root.value.monorepo : null,
    apps,
    committedEnv: rootEnv.isOk() ? rootEnv.value.committedEnv : null,
    error: null,
  };
}
