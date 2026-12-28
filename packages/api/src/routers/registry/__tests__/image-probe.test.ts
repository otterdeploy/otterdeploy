/**
 * Reading an image the way a pull does, against a stand-in for ghcr.io as it
 * was measured: the token endpoint answers 200 to a GitHub App's token, and
 * the registry then refuses the package with a 403.
 */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const requests = vi.hoisted(() => new Array<{ method: string; url: string; auth?: string }>());
vi.mock("@otterdeploy/shared/egress-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@otterdeploy/shared/egress-policy")>();
  const reply = (status: number, body: unknown = null, headers: Record<string, string> = {}) => ({
    ok: status < 400,
    status,
    headers: { get: (name: string) => headers[name] ?? null },
    json: async () => body,
  });
  return {
    ...actual,
    egressFetch: async (
      url: string,
      init: { method?: string; headers?: Record<string, string> },
    ) => {
      const auth = init.headers?.authorization;
      requests.push({ method: init.method ?? "GET", url, auth });
      if (url.includes("unreachable")) throw new Error("no route to host");
      if (url.startsWith("https://ghcr.io/token")) {
        const user = auth && Buffer.from(auth.slice(6), "base64").toString();
        if (!user && url.includes("private")) return reply(401);
        return reply(200, { token: user?.split(":")[0] ?? "anonymous" });
      }
      if (!auth) {
        return reply(401, null, {
          "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io"',
        });
      }
      if (url.includes("private") && auth !== "Bearer pat-user") return reply(403);
      if (url.includes("no-such-tag")) return reply(404);
      return reply(200, { tags: ["1", "2"] });
    },
  };
});
vi.mock("../../../lib/egress-denylist", () => ({
  controlPlaneEgressDenylist: async () => ({ blockedHosts: [], blockedAddresses: [] }),
}));
vi.mock("../../../lib/egress-options", () => ({ egressAllowlist: async () => [] }));

import { imageReference, probeImage } from "../image-probe";
import { fetchRegistryTags } from "../list-tags";

const login = (username: string) => ({ username, password: "secret", serveraddress: "ghcr.io" });
const app = login("x-access-token");
const pat = login("pat-user");

beforeEach(() => void requests.splice(0));

describe("probeImage", () => {
  it("is not fooled by an accepted login: the image decides", async () => {
    expect(await probeImage("ghcr.io/acme/private:1", app)).toBe("refused");
    expect(await probeImage("ghcr.io/acme/private:1", pat)).toBe("readable");
    expect(await probeImage("ghcr.io/acme/private:1", null)).toBe("refused");
    expect(await probeImage("ghcr.io/acme/public:1", null)).toBe("readable");
  });

  it("downloads nothing: it asks for the manifest with HEAD", async () => {
    await probeImage("ghcr.io/acme/public:1", null);
    const manifest = requests.filter((r) => r.url.includes("/manifests/1"));
    expect(manifest.map((r) => r.method)).toEqual(["HEAD", "HEAD"]);
  });

  it("calls anything else unknown, never refused", async () => {
    expect(await probeImage("ghcr.io/acme/public:no-such-tag", app)).toBe("unknown");
    expect(await probeImage("registry.unreachable.test/acme/web", app)).toBe("unknown");
  });
});

it("imageReference reads what a pull would", () => {
  expect(imageReference("nginx")).toBe("latest");
  expect(imageReference("registry:5000/a/b")).toBe("latest");
  expect(imageReference("ghcr.io/a/b:1.2")).toBe("1.2");
  expect(imageReference("ghcr.io/a/b:1.2@sha256:abc")).toBe("sha256:abc");
});

describe("a refused tag listing", () => {
  const list = (credentials: typeof app | null, kind: "github-app" | "anonymous") =>
    fetchRegistryTags({
      host: "ghcr.io",
      repository: "acme/private",
      credentials,
      login: { kind },
    });

  it("names the image, the registry and the login, and never the secret", async () => {
    const refused = await list(app, "github-app");
    const message = refused.isErr() ? refused.error.message : "";
    expect(message).toContain("ghcr.io refused to let Otterdeploy read ghcr.io/acme/private");
    expect(message).toContain("the workspace's GitHub App");
    expect(message).toContain("read:packages");
    expect(message).not.toContain("secret");
    const anonymous = await list(null, "anonymous");
    expect(anonymous.isErr() && anonymous.error.message).toContain("with no login");
  });

  it("works with a login that may read it", async () => {
    const listed = await fetchRegistryTags({
      host: "ghcr.io",
      repository: "acme/private",
      credentials: pat,
      login: { kind: "stored", name: "CI", username: "pat-user" },
    });
    expect(listed.isOk() && listed.value.tags.map((t) => t.name)).toEqual(["1", "2"]);
  });
});
