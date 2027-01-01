/**
 * A GitLab clone with real git, over https, from a server that asks for a
 * login: it works, and the access token is nowhere afterwards but in the
 * environment of the git processes that are gone.
 *
 * The server is git's own `http-backend` behind Bun.serve, under a name that
 * only the address handed to git resolves, so the test also proves that git
 * dials the address the outbound policy checked.
 */
import { gitAccessFor } from "@otterdeploy/api/git/git-access";
import { createId, ID_PREFIX } from "@otterdeploy/shared/id";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LogSink } from "../log-stream";

const root = mkdtempSync(join(tmpdir(), "clone-gitlab-"));
// oxlint-disable-next-line node/no-process-env -- test env setup boundary: the work dir lands under the data folder, read when paths.ts loads
process.env.OTTERDEPLOY_DATA_DIR = join(root, "data");
const { cloneRepoAtSha } = await import("../clone");

const TOKEN = "glpat-clone-secret-token";
const PROJECT = "acme/tools/app";
const bare = join(root, "srv", `${PROJECT}.git`);

function run(cmd: string[], cwd = root): string {
  const r = Bun.spawnSync(cmd, { cwd, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** One CGI exchange with `git http-backend`. */
async function gitBackend(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const proc = Bun.spawn(["git", "http-backend"], {
    env: {
      ...Bun.env,
      GIT_PROJECT_ROOT: join(root, "srv"),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      HTTP_GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
      HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
    },
    stdin: new Uint8Array(await request.arrayBuffer()),
    stdout: "pipe",
  });
  const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
  const text = Buffer.from(out).toString("latin1");
  const end = text.indexOf("\r\n\r\n");
  const headers = new Headers();
  for (const line of text.slice(0, end).split("\r\n")) {
    const colon = line.indexOf(":");
    headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  const status = Number.parseInt(headers.get("status") ?? "200", 10);
  headers.delete("status");
  return new Response(out.slice(end + 4), { status, headers });
}

const seen = { paths: new Array<string>(), refused: 0 };
let server: ReturnType<typeof Bun.serve>;
let redirectTo: string | null = null;
let head = "";
let first = "";

const lines: string[] = [];
const sink: LogSink = {
  write: (_stream, line) => lines.push(line),
  system: (line) => lines.push(line),
  setPhase: () => {},
  close: async () => {},
};

beforeAll(() => {
  const certificate =
    "openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=git.example.com " +
    "-addext subjectAltName=DNS:git.example.com -keyout key.pem -out cert.pem";
  run(certificate.split(" "));
  const work = join(root, "work");
  mkdirSync(work);
  const identity = "git -c commit.gpgsign=false -c user.name=t -c user.email=t@t".split(" ");
  const git = (...args: string[]) => run([...identity, ...args], work);
  git("init", "-q", "-b", "main");
  const commit = (content: string) => {
    writeFileSync(join(work, "VERSION"), content);
    git("add", "VERSION");
    git("commit", "-q", "-m", content);
    return git("rev-parse", "HEAD");
  };
  first = commit("1");
  head = commit("2");
  run(["git", "clone", "-q", "--bare", work, bare]);
  run(["git", "-C", bare, "config", "uploadpack.allowAnySHA1InWant", "true"]);

  const expected = `Basic ${Buffer.from(`oauth2:${TOKEN}`).toString("base64")}`;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: {
      cert: readFileSync(join(root, "cert.pem")),
      key: readFileSync(join(root, "key.pem")),
    },
    fetch(request) {
      seen.paths.push(new URL(request.url).pathname);
      if (redirectTo) return Response.redirect(redirectTo, 302);
      if (request.headers.get("authorization") !== expected) {
        seen.refused++;
        return new Response("no", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="GitLab"' },
        });
      }
      return gitBackend(request);
    },
  });
  // oxlint-disable-next-line node/no-process-env -- test env setup boundary: git trusts the test's own certificate, as it does a real GitLab's
  process.env.GIT_SSL_CAINFO = join(root, "cert.pem");
});

afterAll(() => {
  // oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above)
  delete process.env.GIT_SSL_CAINFO;
  void server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function clone(token: string, sha: string) {
  const host = `git.example.com:${server.port}`;
  const access = gitAccessFor({ host, token }, "127.0.0.1");
  return cloneRepoAtSha({
    cloneUrl: `https://${host}/${PROJECT}.git`,
    ref: "refs/heads/main",
    sha,
    projectId: createId(ID_PREFIX.project),
    deploymentId: createId(ID_PREFIX.deployment),
    installationToken: "",
    access,
    bindingKind: "gitlab",
    sink,
  });
}

const basic = (token: string) => Buffer.from(`oauth2:${token}`).toString("base64");

describe("cloning from GitLab", () => {
  test("logs in, pins the commit, and leaves no token behind", async () => {
    lines.length = 0;
    const { workDir } = await clone(TOKEN, first);
    expect(readFileSync(join(workDir, "VERSION"), "utf8")).toBe("1");
    expect(seen.paths.length).toBeGreaterThan(0);

    // The remote is the plain URL, and no file of the work tree, which is what
    // a `COPY . .` puts in an image, has the token in any form.
    const url = run(["git", "-C", workDir, "remote", "get-url", "origin"]);
    expect(url).toBe(`https://git.example.com:${server.port}/${PROJECT}.git`);
    for (const secret of [TOKEN, basic(TOKEN)]) {
      const grep = Bun.spawnSync(["grep", "-rlaF", secret, workDir]);
      expect(grep.stdout.toString()).toBe("");
      // The log echoes every command line, so this covers the arguments too.
      expect(lines.join("\n")).not.toContain(secret);
    }
    expect(lines.some((line) => line.startsWith("$ git clone"))).toBe(true);
  });

  test("a refused token fails with what to do, and is not in the message", async () => {
    lines.length = 0;
    const wrong = "glpat-not-the-right-one";
    const failed = await clone(wrong, head).then(
      () => "cloned",
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );
    expect(failed).toContain("read_repository");
    for (const secret of [wrong, basic(wrong)]) {
      expect(failed).not.toContain(secret);
      expect(lines.join("\n")).not.toContain(secret);
    }
    expect(seen.refused).toBeGreaterThan(0);
  });

  test("does not follow a redirect with the login", async () => {
    redirectTo = `https://git.example.com:${server.port}/elsewhere`;
    seen.paths.length = 0;
    const failed = await clone(TOKEN, head).then(
      () => "cloned",
      () => "refused",
    );
    redirectTo = null;
    expect(failed).toBe("refused");
    expect(seen.paths.some((path) => path.startsWith("/elsewhere"))).toBe(false);
  });
});

test("a login is for its own host and carries no helper that could keep it", () => {
  const { env } = gitAccessFor({ host: "git.example.com", token: TOKEN }, "fd12::5");
  const settings = new Map(
    [0, 1, 2, 3].map((i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]),
  );
  expect(env.GIT_CONFIG_COUNT).toBe("4");
  expect([...settings.keys()]).toContain("http.https://git.example.com/.extraHeader");
  expect(settings.get("http.curloptResolve")).toBe("git.example.com:443:[fd12::5]");
  expect(settings.get("credential.helper")).toBe("");
});
