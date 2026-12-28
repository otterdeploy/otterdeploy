/**
 * Registry credentials for exactly one docker or buildx command.
 *
 * The credential goes into a `config.json` of its own, in a fresh 0700
 * directory that is removed when the command ends, and reaches the command
 * through `DOCKER_CONFIG`. buildx keeps it on this side and answers the
 * remote BuildKit's authentication requests over the build's own connection:
 * BuildKit holds what it needs in memory for that build, writes none of it to
 * its disk, and no build step can read it.
 */

import { Result } from "better-result";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import type { PushCredentials } from "./docker-push";

/** Docker Hub's credentials are stored under this address, not its hostname. */
const DOCKER_HUB_KEY = "https://index.docker.io/v1/";

/** Process env for a command that needs the credential. */
export type RegistryEnv = Record<"DOCKER_CONFIG" | "BUILDX_CONFIG", string>;

export async function withRegistryAuth<T>(
  credentials: PushCredentials,
  run: (env: RegistryEnv, dir: string) => Promise<T>,
): Promise<T> {
  const { host, username, password } = credentials;
  // oxlint-disable node/no-process-env -- the docker CLI's own configuration, not the platform's
  const usual = process.env.DOCKER_CONFIG ?? join(homedir(), ".docker");
  // Moving DOCKER_CONFIG would move buildx's builder registrations with it.
  const buildxConfig = process.env.BUILDX_CONFIG ?? join(usual, "buildx");
  // oxlint-enable node/no-process-env
  const dir = await mkdtemp(join(tmpdir(), "otter-registry-"));
  try {
    const auth = Buffer.from(`${username}:${password}`).toString("base64");
    const config = {
      auths: { [host === "docker.io" ? DOCKER_HUB_KEY : host]: { auth } },
      // A plugin installed per user (Docker Desktop) lives under the usual one.
      cliPluginsExtraDirs: [join(usual, "cli-plugins")],
    };
    await writeFile(join(dir, "config.json"), JSON.stringify(config), { mode: 0o600 });
    return await run({ DOCKER_CONFIG: dir, BUILDX_CONFIG: buildxConfig }, dir);
  } finally {
    await Result.tryPromise(() => rm(dir, { recursive: true, force: true }));
  }
}
