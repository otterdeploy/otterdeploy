/**
 * Building on an operator's own BuildKit (`BUILDKIT_HOST`). The image used to
 * be loaded into this host's Docker and pushed from there, with the layer
 * cache exported to its disk, so a separate build machine spared it nothing.
 *
 * The builds run against a fake `docker` on PATH that records each command and
 * the registry config it was handed, so what is asserted is what the builder
 * really runs.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LogSink } from "../log-stream";

/* oxlint-disable node/no-process-env -- test env setup boundary: the build modules import the api's env-validating modules, and the fake docker is found through PATH and steered through env */
process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
process.env.REDIS_URL ??= "redis://localhost:6379";
process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
process.env.BETTER_AUTH_SECRET ??= "test-secret-test-secret-test-secret-0123456789";
process.env.CORS_ORIGIN ??= "http://localhost:3000";

const root = mkdtempSync(join(tmpdir(), "otter-remote-buildkit-"));
const DIGEST = `sha256:${"b".repeat(64)}`;
/** Records argv, and the registry config a command was given. Answers a push
 *  build with a digest, or with what `fail` holds, and an image config with
 *  what `config` holds. */
writeFileSync(
  join(root, "docker"),
  `#!/bin/sh
printf '%s\\n' "$*" >> "${root}/calls"
[ -n "$DOCKER_CONFIG" ] && [ -f "$DOCKER_CONFIG/config.json" ] && cat "$DOCKER_CONFIG/config.json" > "${root}/registry-config"
case "$*" in
  *imagetools*) cat "${root}/config" ;;
  "buildx build"*)
    [ -f "${root}/fail" ] && { cat "${root}/fail" >&2; exit 1; }
    while [ $# -gt 0 ]; do
      [ "$1" = "--metadata-file" ] && echo '{"containerimage.digest":"${DIGEST}"}' > "$2"
      shift
    done ;;
esac
exit 0
`,
);
chmodSync(join(root, "docker"), 0o755);
const realPath = process.env.PATH;
process.env.PATH = `${root}:${realPath}`;
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(root, { recursive: true, force: true });
});
/* oxlint-enable node/no-process-env */

const { encryptForDomain } = await import("@otterdeploy/api/lib/crypto");
const { ensureBuildxBuilder } = await import("../buildx");
const { buildComposeService } = await import("../compose-build-service");
const { composePushRepository } = await import("../compose-push-target");
const { buildkitTlsMountFlags } = await import("../helper-args");
const { assertGhcrAcceptsPush } = await import("../ghcr-write-check");
const { readImageVolumes } = await import("../image-volumes");
const { buildImage } = await import("../pipeline-image-build");
const { describePushFailure } = await import("../push-failure");
const { remoteBuildRefusal, unauthenticatedBuildkitWarning } = await import("../remote-buildkit");

const lines: string[] = [];
const sink: LogSink = {
  write: (_stream, line) => void lines.push(line),
  system: (line) => void lines.push(line),
  setPhase: () => {},
  close: async () => {},
};

const PASSWORD = "registry-password";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const registry = {
  kind: "stored" as const,
  host: "registry.example.com",
  username: "robot",
  encryptedPassword: await encryptForDomain(PASSWORD, "registry-creds"),
};

const calls = () =>
  existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8") : "";

beforeEach(() => {
  lines.length = 0;
  for (const file of ["calls", "registry-config", "fail"])
    rmSync(join(root, file), { force: true });
});

describe("a service build", () => {
  function build(pushFromBuildkit: typeof registry | null) {
    const workDir = mkdtempSync(join(root, "work-"));
    writeFileSync(join(workDir, "Dockerfile"), "FROM scratch\n");
    return buildImage({
      pushFromBuildkit,
      buildConfig: null,
      builder: "auto",
      workDir,
      sourceSubdir: null,
      imageRepository: "registry.example.com/acme/web",
      gitSha: SHA,
      commitSha: SHA,
      cacheBuilder: "otterdeploy-rootless",
      cachePath: null,
      noCache: false,
      turboCache: { env: {} },
      serviceEnv: { env: {}, secretValues: [] },
      sink,
    });
  }

  test("goes from BuildKit straight to the registry and is named by digest", async () => {
    const built = await build(registry);
    expect(built.image).toBe(`registry.example.com/acme/web:${SHA}@${DIGEST}`);
    expect(built.digest).toBe(DIGEST);
    const ran = calls();
    expect(ran).toContain("--push");
    expect(ran).toContain(`-t registry.example.com/acme/web:${SHA}`);
    expect(ran).toContain("-t registry.example.com/acme/web:latest");
    expect(ran).not.toContain("--load");
    expect(ran).not.toContain("--cache-to");
    // One command: no login, and no push from this host.
    expect(ran.trim().split("\n")).toHaveLength(1);
  });

  test("hands the credential to that one command and leaves nothing behind", async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("otter-registry-"));
    await build(registry);
    const auth = Buffer.from(`robot:${PASSWORD}`).toString("base64");
    expect(JSON.parse(readFileSync(join(root, "registry-config"), "utf8"))).toMatchObject({
      auths: { "registry.example.com": { auth } },
    });
    const after = readdirSync(tmpdir()).filter((name) => name.startsWith("otter-registry-"));
    expect(after).toEqual(before);
    for (const text of [calls(), lines.join("\n")]) {
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(auth);
    }
  });

  test("without an operator's BuildKit is loaded here, as before", async () => {
    const built = await build(null);
    expect(built).toMatchObject({ image: `registry.example.com/acme/web:${SHA}`, digest: null });
    expect(calls()).toContain("--load");
    expect(calls()).not.toContain("--push");
    expect(existsSync(join(root, "registry-config"))).toBe(false);
  });

  test("a push the registry rejects is not reported as a broken Dockerfile", async () => {
    writeFileSync(
      join(root, "fail"),
      "ERROR: failed to push registry.example.com/acme/web:abc: unexpected status: 401 Unauthorized\n",
    );
    const message = await build(registry).then(
      () => "built",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(message).toContain("registry.example.com/acme/web did not accept it");
    expect(message).toContain("under Registries");
  });
});

describe("a compose service", () => {
  test("is pushed to the repository of its own image", async () => {
    const workDir = mkdtempSync(join(root, "compose-"));
    writeFileSync(join(workDir, "Dockerfile"), "FROM scratch\n");
    const built = await buildComposeService({
      serviceName: "web",
      build: { context: "." },
      stackVars: { vars: {}, secretKeys: new Set() },
      organizationId: "org",
      projectId: "prj",
      imageRepository: "otterdeploy-local/stack",
      registry: null,
      pushTarget: { imageRepository: "registry.example.com/acme/web", registry },
      workDir,
      gitSha: SHA,
      commitSha: SHA,
      cacheBuilder: "otterdeploy-rootless",
      sink,
    });
    expect(built.unwrap()).toBe(`registry.example.com/acme/web:${SHA}@${DIGEST}`);
    expect(calls()).not.toContain("--load");
    expect(calls()).not.toContain("--cache-to");
  });

  test("needs an image that says where it goes", () => {
    const repository = (image: string | null) => composePushRepository({ name: "web", image });
    expect(repository("ghcr.io/acme/web:1.2").unwrap()).toBe("ghcr.io/acme/web");
    expect(repository("registry:5000/acme/web").unwrap()).toBe("registry:5000/acme/web");
    for (const image of [null, "${REGISTRY}/web"]) {
      const refused = repository(image);
      expect(refused.isErr() && refused.error.message).toContain('for "web"');
    }
  });
});

describe("the VOLUME paths of an image that is only in its registry", () => {
  test("are read from the registry", async () => {
    writeFileSync(join(root, "config"), '{"config":{"Volumes":{"/data":{},"/cache":{}}}}');
    const image = `registry.example.com/acme/web:${SHA}@${DIGEST}`;
    expect((await readImageVolumes(image, sink, registry)).unwrap()).toEqual(["/cache", "/data"]);
    expect(calls()).toContain(`imagetools inspect --format {{json .Image}} ${image}`);
    expect(existsSync(join(root, "registry-config"))).toBe(true);
  });

  test("are none when the image declares none", async () => {
    writeFileSync(join(root, "config"), '{"config":{"Cmd":["true"]}}');
    expect((await readImageVolumes("r/x", sink, registry)).unwrap()).toEqual([]);
  });
});

describe("the connection to BuildKit", () => {
  const tcp = "tcp://buildkit.internal:1234";

  test("uses the client certificates, under a builder name of their own", async () => {
    const tlsDir = mkdtempSync(join(root, "tls-"));
    const opts = { buildkit: { host: tcp, tlsDir }, allowUnisolated: false };
    const incomplete = await ensureBuildxBuilder(sink, opts);
    expect(incomplete.isErr() && incomplete.error.message).toContain("ca.pem, cert.pem, key.pem");

    for (const file of ["ca.pem", "cert.pem", "key.pem"]) writeFileSync(join(tlsDir, file), "x");
    const name = (await ensureBuildxBuilder(sink, opts)).unwrap();
    expect(name).toStartWith("otterdeploy-remote-");
    expect(calls()).toContain(
      `--name ${name} --driver remote --driver-opt cacert=${tlsDir}/ca.pem,cert=${tlsDir}/cert.pem,key=${tlsDir}/key.pem --bootstrap ${tcp}`,
    );
    expect(lines.join("\n")).not.toContain("warning");
  });

  test("is called out when it is not authenticated", async () => {
    await ensureBuildxBuilder(sink, {
      buildkit: { host: tcp, tlsDir: "" },
      allowUnisolated: false,
    });
    expect(lines.join("\n")).toContain("without client certificates");
    const quiet = [
      { host: tcp, tlsDir: "/certs" },
      { host: "tcp://127.0.0.1:1234", tlsDir: "" },
      { host: "unix:///run/buildkit/buildkitd.sock", tlsDir: "" },
      { host: "", tlsDir: "" },
    ];
    for (const config of quiet) expect(unauthenticatedBuildkitWarning(config)).toBeNull();
  });

  test("the build container gets the certificates read-only", () => {
    expect(buildkitTlsMountFlags("")).toEqual([]);
    expect(buildkitTlsMountFlags("/etc/buildkit-tls")).toEqual([
      "--mount",
      "type=bind,source=/etc/buildkit-tls,target=/etc/buildkit-tls,readonly",
    ]);
  });
});

describe("a build that has nowhere to go", () => {
  test("is refused on a remote BuildKit when the service has no image repository", () => {
    const refusal = remoteBuildRefusal({ host: "tcp://b:1234", imageRepository: null });
    expect(refusal).toContain("Set an image repository");
    expect(remoteBuildRefusal({ host: "tcp://b:1234", imageRepository: "ghcr.io/a/b" })).toBeNull();
  });

  test("is not refused where the image can stay on this machine", () => {
    for (const host of ["", "unix:///run/buildkit.sock", "docker-container://buildkitd"]) {
      expect(remoteBuildRefusal({ host, imageRepository: null })).toBeNull();
    }
  });
});

describe("a push to ghcr.io with the GitHub App's login", () => {
  const login = { host: "ghcr.io", username: "x-access-token", password: PASSWORD };
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** ghcr.io as measured: the token is issued, `upload` answers the push. */
  function ghcr(upload: () => Response) {
    asked.length = 0;
    const answer = async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      asked.push(`${method} ${String(url)}`);
      if (String(url).includes("/token?")) return Response.json({ token: "issued" });
      return method === "POST" ? upload() : new Response(null, { status: 204 });
    };
    globalThis.fetch = Object.assign(answer, { preconnect: realFetch.preconnect });
  }
  const check = () =>
    assertGhcrAcceptsPush("ghcr.io/acme/web", login).then(
      () => "accepted",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

  test("is refused before the build, saying what to add", async () => {
    ghcr(() => new Response(null, { status: 403 }));
    const message = await check();
    expect(message).toContain("push ghcr.io/acme/web with the GitHub App's login");
    expect(message).toContain("personal access token (classic) that has write:packages");
    expect(message).not.toContain(PASSWORD);
  });

  test("goes ahead when it is accepted, and drops the upload it opened", async () => {
    const headers = { location: "/v2/acme/web/blobs/uploads/1" };
    ghcr(() => new Response(null, { status: 202, headers }));
    expect(await check()).toBe("accepted");
    expect(asked.at(-1)).toBe("DELETE https://ghcr.io/v2/acme/web/blobs/uploads/1");
  });

  test("is left to the push itself when ghcr.io gives no clear answer", async () => {
    ghcr(() => new Response(null, { status: 503 }));
    expect(await check()).toBe("accepted");
    ghcr(() => {
      throw new Error("connection reset");
    });
    expect(await check()).toBe("accepted");
  });
});

test("only a rejected push reads as one", () => {
  expect(describePushFailure("ERROR: failed to solve: process did not complete")).toBeNull();
  expect(
    describePushFailure("ERROR: failed to push registry:5000/a/b:tag: dial tcp: timeout"),
  ).toContain("able to reach that registry");
  expect(
    describePushFailure("ERROR: failed to push ghcr.io/acme/web:tag: 403 Forbidden"),
  ).toContain("personal access token (classic)");
});
