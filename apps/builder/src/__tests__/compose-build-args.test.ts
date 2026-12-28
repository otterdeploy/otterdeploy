/**
 * `build.args` of a compose file were parsed and then dropped: a Dockerfile
 * with `ARG API_URL` was built with its default, and nothing said so.
 *
 * Every build here starts from compose text, goes through the real parser, and
 * runs against a fake `docker` (and `railpack`) on PATH that records its argv.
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
// The builder's own environment holds a value under a name a stack may use.
process.env.PLATFORM_ONLY = "platform-secret";

const root = mkdtempSync(join(tmpdir(), "otter-compose-args-"));
const argvLog = join(root, "argv");
const DIGEST = `sha256:${"c".repeat(64)}`;
/** Records argv NUL-separated, and prints what BuildKit would for a step that
 *  holds a build arg's value. A build that pushes also reports its digest. */
writeFileSync(
  join(root, "docker"),
  `#!/bin/sh
printf '%s\\0' "$@" > "${argvLog}"
echo "#7 [2/2] ENV TOKEN=\${FAKE_STEP_VALUE}"
while [ $# -gt 0 ]; do
  [ "$1" = "--metadata-file" ] && echo '{"containerimage.digest":"${DIGEST}"}' > "$2"
  shift
done
exit 0
`,
);
writeFileSync(join(root, "railpack"), `#!/bin/sh\nprintf '%s\\0' "$@" > "${argvLog}.railpack"\n`);
chmodSync(join(root, "docker"), 0o755);
chmodSync(join(root, "railpack"), 0o755);
const realPath = process.env.PATH;
process.env.PATH = `${root}:${realPath}`;
afterAll(() => {
  process.env.PATH = realPath;
  delete process.env.PLATFORM_ONLY;
  delete process.env.FAKE_STEP_VALUE;
  rmSync(root, { recursive: true, force: true });
});
const fakeStepValue = (value: string) => {
  process.env.FAKE_STEP_VALUE = value;
};
/* oxlint-enable node/no-process-env */

const { parseCompose } = await import("@otterdeploy/api/stack/compose/parse");
const { encryptForDomain } = await import("@otterdeploy/api/lib/crypto");
const { buildComposeService } = await import("../compose-build-service");

const REGISTRY_PASSWORD = "registry-password";
/** Where a remote BuildKit pushes `web`. */
const pushTarget = {
  imageRepository: "registry.example.com/acme/web",
  registry: {
    kind: "stored" as const,
    host: "registry.example.com",
    username: "robot",
    encryptedPassword: await encryptForDomain(REGISTRY_PASSWORD, "registry-creds"),
  },
};

let lines: string[] = [];
const sink: LogSink = {
  write: (_stream, line) => void lines.push(line),
  system: (line) => void lines.push(line),
  setPhase: () => {},
  close: async () => {},
};

beforeEach(() => {
  lines = [];
  fakeStepValue("");
  rmSync(argvLog, { force: true });
  rmSync(`${argvLog}.railpack`, { force: true });
});

function argvOf(file: string): string[] {
  if (!existsSync(file)) throw new Error(`${file} was never written`);
  return readFileSync(file, "utf8").split("\0");
}

/** Build the `web` service of `compose`, on a remote BuildKit with `remote`;
 *  returns its `--build-arg` values. */
async function build(
  args: string,
  opts: {
    vars?: Record<string, string>;
    secretKeys?: string[];
    dockerfile?: string | null;
    remote?: boolean;
    commitSha?: string;
  } = {},
): Promise<string[]> {
  const parsed = parseCompose(
    `services:\n  web:\n    build:\n      context: .\n      args:\n${args}\n`,
  );
  if (parsed.isErr()) throw parsed.error;
  const web = parsed.value.services[0];
  if (!web?.build) throw new Error("expected a build service");
  const workDir = mkdtempSync(join(root, "stack-"));
  const dockerfile =
    opts.dockerfile === undefined ? "FROM scratch\nARG API_URL\n" : opts.dockerfile;
  if (dockerfile !== null) writeFileSync(join(workDir, "Dockerfile"), dockerfile);
  else writeFileSync(join(workDir, "package.json"), JSON.stringify({ name: "web" }));
  const built = await buildComposeService({
    serviceName: "web",
    build: web.build,
    stackVars: { vars: opts.vars ?? {}, secretKeys: new Set(opts.secretKeys) },
    organizationId: "org",
    projectId: "prj",
    imageRepository: "local/stack",
    registry: null,
    pushTarget: opts.remote ? pushTarget : null,
    workDir,
    gitSha: "0123456789abcdef0123456789abcdef01234567",
    commitSha: opts.commitSha ?? null,
    cacheBuilder: null,
    sink,
  });
  if (built.isErr()) throw built.error;
  const argv = argvOf(argvLog);
  return argv.filter((_, i) => argv[i - 1] === "--build-arg");
}

describe("build.args reach docker build", () => {
  test("in both spellings, with refs filled in from the stack's variables", async () => {
    const vars = { HOST: "api.example.com" };
    const expected = [
      "API_URL=https://api.example.com/v1",
      "MODE=production",
      "LITERAL=${HOST}",
      "SPACED=a b=c",
    ];
    expect(
      await build(
        `        API_URL: https://\${HOST}/v1
        MODE: \${MODE:-production}
        LITERAL: $\${HOST}
        SPACED: a b=c`,
        { vars },
      ),
    ).toEqual(expected);
    expect(
      await build(
        `        - API_URL=https://\${HOST}/v1
        - MODE=\${MODE:-production}
        - LITERAL=$\${HOST}
        - SPACED=a b=c`,
        { vars },
      ),
    ).toEqual(expected);
  });

  test("an unset variable is blank, and the log says which one", async () => {
    expect(await build("        - API_URL=https://${HOST}")).toEqual(["API_URL=https://"]);
    expect(lines.join("\n")).toContain("HOST is not set on this stack");
  });

  test("an arg without a value takes the stack's variable of that name", async () => {
    const vars = { API_URL: "https://api.example.com" };
    expect(await build("        - API_URL", { vars })).toEqual(["API_URL=https://api.example.com"]);
    expect(await build("        API_URL:", { vars })).toEqual(["API_URL=https://api.example.com"]);
  });

  test("and is never read from the builder's own environment", async () => {
    // `--build-arg PLATFORM_ONLY` alone would make docker read it from there.
    expect(await build("        - PLATFORM_ONLY")).toEqual([]);
    expect(await build("        - API_URL=${PLATFORM_ONLY}")).toEqual(["API_URL="]);
    expect(argvOf(argvLog)).not.toContain("PLATFORM_ONLY");
    expect(lines.join("\n")).toContain("PLATFORM_ONLY not passed");
    expect(lines.join("\n")).not.toContain("platform-secret");
  });

  test("a changed variable changes the command for the same commit", async () => {
    const at = (HOST: string) => build("        API_URL: ${HOST}", { vars: { HOST } });
    expect(await at("one")).not.toEqual(await at("two"));
  });

  test("a ${{…}} reference is not resolved, and the log says so", async () => {
    await build("        API_URL: ${{project.API_URL}}");
    expect(lines.join("\n")).toContain("API_URL still contains a ${{…}} reference");
  });
});

describe("the build log", () => {
  test("shows plain values and hides those made of a secret variable", async () => {
    fakeStepValue("s3cret-token");
    const passed = await build(
      `        PLAIN: visible-value
        FEED: https://user:\${TOKEN}@feed.example.com
        TOKEN:
        PIN: \${PIN}`,
      {
        vars: { TOKEN: "s3cret-token", PIN: "4711" },
        secretKeys: ["TOKEN", "PIN"],
      },
    );
    // The build itself gets the real thing.
    expect(passed).toEqual([
      "PLAIN=visible-value",
      "FEED=https://user:s3cret-token@feed.example.com",
      "PIN=4711",
      "TOKEN=s3cret-token",
    ]);
    const log = lines.join("\n");
    expect(log).toContain("PLAIN=visible-value");
    expect(log).toContain("FEED=https://user:***@feed.example.com");
    expect(log).toContain("ENV TOKEN=***");
    expect(log).not.toContain("s3cret-token");
    expect(log).not.toContain("4711");
  });
});

test("a secret read without braces is hidden like any other", async () => {
  const passed = await build("        FEED: https://user:$TOKEN@feed.example.com", {
    vars: { TOKEN: "s3cret-token" },
    secretKeys: ["TOKEN"],
  });
  expect(passed).toEqual(["FEED=https://user:s3cret-token@feed.example.com"]);
  expect(lines.join("\n")).not.toContain("s3cret-token");
});

describe("a service without a Dockerfile", () => {
  test("gets its args as environment variables of the Railpack build", async () => {
    await build("        API_URL: ${HOST}\n        BARE:", {
      dockerfile: null,
      vars: { HOST: "s3cret-host" },
      secretKeys: ["HOST"],
    });
    const prepare = argvOf(`${argvLog}.railpack`);
    expect(prepare.filter((_, i) => prepare[i - 1] === "--env")).toContain("API_URL");
    const secretIds = argvOf(argvLog).filter((arg) => arg.startsWith("id=API_URL,"));
    expect(secretIds).toHaveLength(1);
    const log = lines.join("\n");
    expect(log).toContain("web has no Dockerfile");
    expect(log).toContain("during the build: API_URL");
    expect(log).toContain("BARE not set");
    expect(log).not.toContain("s3cret-host");
  });
});

describe("on a remote BuildKit", () => {
  const vars = { TOKEN: "s3cret-token" };
  const secretKeys = ["TOKEN"];

  /** The build pushed to the service's own repository, and neither the arg's
   *  secret nor the registry's password shows in its log. */
  function expectPushedAndMasked(): string {
    const argv = argvOf(argvLog);
    expect(argv).toContain("--push");
    expect(argv).not.toContain("--load");
    expect(argv.some((arg) => arg.startsWith(`${pushTarget.imageRepository}:`))).toBe(true);
    const log = lines.join("\n");
    expect(log).toContain(`@${DIGEST}`);
    expect(log).toContain("ENV TOKEN=***");
    expect(log).not.toContain("s3cret-token");
    return log;
  }

  test("a Dockerfile gets its args, and the log hides the secret ones", async () => {
    fakeStepValue("s3cret-token");
    const commitSha = "0123456789abcdef0123456789abcdef01234567";
    const passed = await build(
      "        PLAIN: visible-value\n        TOKEN:\n        SOURCE_COMMIT: mine",
      {
        remote: true,
        vars,
        secretKeys,
        commitSha,
        dockerfile: "FROM scratch\nARG PLAIN\nARG TOKEN\nARG SOURCE_COMMIT\n",
      },
    );
    // A person's own value wins over the commit.
    expect(passed.toSorted()).toEqual([
      "PLAIN=visible-value",
      "SOURCE_COMMIT=mine",
      "TOKEN=s3cret-token",
    ]);
    expect(expectPushedAndMasked()).toContain("PLAIN=visible-value");
  });

  test("Railpack gets them as build-time env, and the log hides the secret ones", async () => {
    fakeStepValue("s3cret-token");
    await build("        TOKEN:", { remote: true, vars, secretKeys, dockerfile: null });
    const prepare = argvOf(`${argvLog}.railpack`);
    expect(prepare.filter((_, i) => prepare[i - 1] === "--env")).toContain("TOKEN");
    expect(argvOf(argvLog).filter((arg) => arg.startsWith("id=TOKEN,"))).toHaveLength(1);
    expect(expectPushedAndMasked()).toContain("during the build: TOKEN");
  });

  test("the registry's password stays hidden beside them", async () => {
    fakeStepValue(REGISTRY_PASSWORD);
    for (const dockerfile of ["FROM scratch\n", null]) {
      await build("        TOKEN:", { remote: true, vars, secretKeys, dockerfile });
      expect(lines.join("\n")).toContain("ENV TOKEN=***");
      expect(lines.join("\n")).not.toContain(REGISTRY_PASSWORD);
    }
  });
});
