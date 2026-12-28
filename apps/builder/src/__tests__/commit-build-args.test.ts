/**
 * A Dockerfile that refuses to build without a full commit id
 * (`ARG SOURCE_COMMIT` plus a length check) could not be built from a git
 * service: only the configured `buildArgs` reached `docker build`.
 *
 * The builds here run against a fake `docker` on PATH that records its argv,
 * so what is asserted is the exact command line the builder spawns.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LogSink } from "../log-stream";

/* oxlint-disable node/no-process-env -- test env setup boundary: the build modules import the api's env-validating modules, and the fake docker is found through PATH */
process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
process.env.REDIS_URL ??= "redis://localhost:6379";
process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
process.env.BETTER_AUTH_SECRET ??= "test-secret-test-secret-test-secret-0123456789";
process.env.CORS_ORIGIN ??= "http://localhost:3000";

const root = mkdtempSync(join(tmpdir(), "otter-commit-args-"));
const argvLog = join(root, "argv");
writeFileSync(join(root, "docker"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvLog}"\n`);
chmodSync(join(root, "docker"), 0o755);
const realPath = process.env.PATH;
process.env.PATH = `${root}:${realPath}`;
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(root, { recursive: true, force: true });
});
/* oxlint-enable node/no-process-env */

const { declaredBuildArgs, withCommitBuildArgs } = await import("../commit-build-args");
const { buildComposeService } = await import("../compose-build-service");
const { runImageBuild } = await import("../pipeline-image-build");

const SHA = "0123456789abcdef0123456789abcdef01234567";
const DECLARES = "FROM scratch\nARG SOURCE_COMMIT\nRUN test ${#SOURCE_COMMIT} -eq 40\n";

const sink: LogSink = {
  write: () => {},
  system: () => {},
  setPhase: () => {},
  close: async () => {},
};

/** The `--build-arg` values the last `docker` call was given. */
function passedBuildArgs(): string[] {
  if (!existsSync(argvLog)) throw new Error("docker was never called");
  const argv = readFileSync(argvLog, "utf8").split("\n");
  return argv.filter((_, i) => argv[i - 1] === "--build-arg");
}

beforeEach(() => rmSync(argvLog, { force: true }));

describe("declaredBuildArgs", () => {
  test("finds ARG in every form and stage", () => {
    const names = declaredBuildArgs(
      [
        "ARG BASE=node:24",
        "FROM $BASE AS build",
        "arg LOWER",
        "ARG ONE TWO=2 \\",
        "  # a comment inside the continuation",
        "  THREE",
        "FROM scratch",
        'ARG SOURCE_COMMIT="unknown"',
        "RUN echo ARG NOT_THIS",
        "# ARG NOR_THIS",
        "ENV NOR_THAT=1",
      ].join("\n"),
    );
    expect([...names]).toEqual(["BASE", "LOWER", "ONE", "TWO", "THREE", "SOURCE_COMMIT"]);
  });
});

describe("withCommitBuildArgs", () => {
  test("passes only the names the Dockerfile declares", () => {
    const pass = (dockerfile: string) =>
      withCommitBuildArgs({ dockerfile, commitSha: SHA, configured: {} });
    expect(pass("FROM scratch\n")).toEqual({});
    expect(pass("FROM scratch\nRUN echo $SOURCE_COMMIT\n")).toEqual({});
    expect(pass(DECLARES)).toEqual({ SOURCE_COMMIT: SHA });
    expect(pass("FROM scratch\nARG SOURCE_COMMIT OTTERDEPLOY_GIT_COMMIT_SHA\n")).toEqual({
      SOURCE_COMMIT: SHA,
      OTTERDEPLOY_GIT_COMMIT_SHA: SHA,
    });
  });

  test("a configured value wins, an empty one included", () => {
    const withConfigured = (configured: Record<string, string>) =>
      withCommitBuildArgs({ dockerfile: DECLARES, commitSha: SHA, configured });
    expect(withConfigured({ SOURCE_COMMIT: "mine" })).toEqual({ SOURCE_COMMIT: "mine" });
    expect(withConfigured({ SOURCE_COMMIT: "" })).toEqual({ SOURCE_COMMIT: "" });
    expect(withConfigured({ NODE_ENV: "production" })).toEqual({
      NODE_ENV: "production",
      SOURCE_COMMIT: SHA,
    });
  });

  test("anything but a full commit id adds nothing", () => {
    for (const commitSha of [null, "0123456", "main", "dep_01h455vb4pex5vsknk084sn02q"]) {
      expect(withCommitBuildArgs({ dockerfile: DECLARES, commitSha, configured: {} })).toEqual({});
    }
  });
});

describe("the docker build a service runs", () => {
  async function build(
    dockerfile: string,
    opts: { commitSha?: string | null; buildArgs?: Record<string, string> } = {},
  ): Promise<string[]> {
    const workDir = mkdtempSync(join(root, "work-"));
    writeFileSync(join(workDir, "Dockerfile"), dockerfile);
    await runImageBuild({
      buildConfig: opts.buildArgs ? { builder: "dockerfile", buildArgs: opts.buildArgs } : null,
      builder: opts.buildArgs ? "dockerfile" : "auto",
      workDir,
      sourceSubdir: null,
      imageRepository: "local/web",
      gitSha: SHA,
      commitSha: opts.commitSha === undefined ? SHA : opts.commitSha,
      cacheBuilder: null,
      cachePath: null,
      noCache: false,
      turboCache: { env: {} },
      serviceEnv: { env: {}, secretValues: [] },
      sink,
    });
    return passedBuildArgs();
  }

  test("a git build tells the Dockerfile its full commit, with nothing configured", async () => {
    expect(await build(DECLARES)).toEqual([`SOURCE_COMMIT=${SHA}`]);
  });

  test("a Dockerfile that doesn't declare it runs the same command on every commit", async () => {
    expect(await build("FROM scratch\nRUN true\n")).toEqual([]);
  });

  test("the service's own build arg wins", async () => {
    expect(await build(DECLARES, { buildArgs: { SOURCE_COMMIT: "pinned" } })).toEqual([
      "SOURCE_COMMIT=pinned",
    ]);
  });

  test("an uploaded source has no commit to pass", async () => {
    expect(await build(DECLARES, { commitSha: null })).toEqual([]);
  });
});

describe("the docker build a compose service runs", () => {
  async function build(opts: {
    commitSha: string | null;
    args?: Record<string, string>;
    passthroughArgs?: string[];
  }): Promise<string[]> {
    const workDir = mkdtempSync(join(root, "compose-"));
    writeFileSync(join(workDir, "Dockerfile"), DECLARES);
    const built = await buildComposeService({
      serviceName: "web",
      build: { context: ".", args: opts.args, passthroughArgs: opts.passthroughArgs },
      stackVars: { vars: {}, secretKeys: new Set() },
      organizationId: "org",
      projectId: "prj",
      imageRepository: "local/stack",
      registry: null,
      pushTarget: null,
      workDir,
      gitSha: SHA,
      commitSha: opts.commitSha,
      cacheBuilder: null,
      sink,
    });
    expect(built.isOk()).toBe(true);
    return passedBuildArgs();
  }

  test("a git stack passes its commit; an inline one has none", async () => {
    expect(await build({ commitSha: SHA })).toEqual([`SOURCE_COMMIT=${SHA}`]);
    // An inline stack's `gitSha` is a content hash that LOOKS like a commit.
    expect(await build({ commitSha: null })).toEqual([]);
  });

  test("a value the compose file sets wins, a blank one included", async () => {
    const own = (value: string) => build({ commitSha: SHA, args: { SOURCE_COMMIT: value } });
    expect(await own("mine")).toEqual(["SOURCE_COMMIT=mine"]);
    expect(await own("")).toEqual(["SOURCE_COMMIT="]);
  });

  test("a bare name nothing sets still gets the commit", async () => {
    expect(await build({ commitSha: SHA, passthroughArgs: ["SOURCE_COMMIT"] })).toEqual([
      `SOURCE_COMMIT=${SHA}`,
    ]);
  });
});
