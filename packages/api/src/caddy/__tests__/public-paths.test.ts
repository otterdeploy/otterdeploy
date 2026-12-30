import { publicRoutesSchema, type PublicRoute } from "@otterdeploy/shared/netbird-routes";
import { describe, expect, it, vi } from "vite-plus/test";

import { serviceNetworkSchema } from "../../stack/manifest/network";
import { buildHttpBlock, type ProxyRouteInput } from "../builder";

const rules: PublicRoute[] = [
  { path: "/auth/callback", methods: ["GET"] },
  { path: "/hooks/*", methods: ["POST"], allowedIps: ["192.0.2.0/24", "2001:db8::1"] },
];
const route: ProxyRouteInput = {
  projectId: "project_demo",
  domain: "crm.example.org",
  type: "http",
  protocol: "http",
  layer4Alpn: null,
  upstreamHost: "od-demo-crm",
  upstreamPort: 3000,
  usesAcme: true,
  publicRoutes: rules,
};

describe("NetBird public exceptions", () => {
  it("only accepts explicit methods and unambiguous path boundaries", () => {
    const rule = { path: "/hooks/*", methods: ["POST"] };
    for (const path of [
      "/",
      "/*",
      "/**",
      "//auth",
      "/hooks*",
      "/x/*/bar",
      "/x/..",
      "/./y",
      "/x%2fy",
      "/x?token=1",
      "/x#z",
      "/x\\z",
      "/x\n}",
      "/x;z",
      "/x//y",
    ]) {
      expect(publicRoutesSchema.safeParse([{ ...rule, path }]).success, path).toBe(false);
    }
    for (const override of [
      { methods: [] },
      { methods: ["CONNECT"] },
      { methods: ["GET", "GET"] },
      { allowedIps: [] },
      { allowedIps: ["127.0.0.1/33"] },
      { allowedIps: ["1.2.3.4\n}"] },
      { allowedIps: ["example.org"] },
      { allowed_ips: ["10.0.0.0/8"] },
      { customDirectives: "respond 200" },
    ])
      expect(publicRoutesSchema.safeParse([{ ...rule, ...override }]).success).toBe(false);
    expect(publicRoutesSchema.safeParse([...rules, { ...rule, path: "/hooks/item" }]).success).toBe(
      false,
    );
    expect(
      publicRoutesSchema.safeParse([...rules, { path: "/hooks/item", methods: ["GET"] }]).success,
    ).toBe(true);
    expect(
      serviceNetworkSchema.safeParse({ provider: "netbird", enabled: false, publicRoutes: rules })
        .success,
    ).toBe(false);
    expect(
      serviceNetworkSchema.safeParse({
        provider: "netbird",
        swarmNetwork: "net",
        domain: "*.example.org",
        publicRoutes: rules,
      }).success,
    ).toBe(false);
  });

  it("emits no default proxy, including with an empty or corrupt policy", () => {
    const block = buildHttpBlock(route);
    expect(block).toContain("method GET");
    expect(block).toContain("client_ip 192.0.2.0/24 2001:db8::1");
    expect(block).toContain("respond 404");
    expect(block).not.toContain("reverse_proxy od-demo-crm");
    for (const publicRoutes of [[], [{ path: "/*", methods: ["GET" as const] }]]) {
      const closed = buildHttpBlock({ ...route, publicRoutes });
      expect(closed).not.toContain("reverse_proxy");
      expect(closed).toContain("respond 404");
    }
    expect(() => buildHttpBlock({ ...route, customDirectives: "respond 200" })).toThrow();
    expect(() => buildHttpBlock({ ...route, protected: true })).toThrow();
    expect(buildHttpBlock({ ...route, publicRoutes: undefined })).toContain(
      "reverse_proxy od-demo-crm:3000",
    );
  });
});

// Exercise the real Caddy matcher semantics when the binary is installed.
// Bind both listeners to loopback and keep all Caddy state in a scratch dir.
const caddy = Bun.which("caddy");
it.skipIf(!caddy)(
  "forwards the original callback but denies ambiguous paths and spoofed source addresses",
  async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "od-public-paths-"));
    const seen: string[] = [];
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        seen.push(request.method + " " + new URL(request.url).pathname);
        return Response.json(
          {
            query: new URL(request.url).search,
            override: request.headers.get("X-HTTP-Method-Override"),
          },
          { headers: { Location: "/after?token=redirect-secret" } },
        );
      },
    });
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    const logPath = join(dir, "access.json");
    const site = buildHttpBlock(
      {
        ...route,
        publicRoutes: [
          ...rules,
          { path: "/events/*", methods: ["POST"], allowedIps: ["127.0.0.1/32"] },
        ],
      },
      { edgeLogSink: "127.0.0.1:9100" },
    )
      .replace("output net 127.0.0.1:9100", "output file " + JSON.stringify(logPath))
      .replace("crm.example.org {", "http://127.0.0.1:" + port + " {\n bind 127.0.0.1")
      .replaceAll("od-demo-crm:3000", "127.0.0.1:" + origin.port);
    const config = join(dir, "Caddyfile");
    await Bun.write(config, "{\n admin off\n auto_https off\n}\n" + site + "\n");
    const edge = Bun.spawn([caddy ?? "caddy", "run", "--config", config], {
      cwd: dir,
      env: { XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir, HOME: dir },
      stderr: "pipe",
      stdout: "ignore",
    });
    const visit = (path: string, method = "GET") =>
      fetch("http://127.0.0.1:" + port + path, {
        method,
        headers: {
          Referer: "https://crm.example.org/login?code=referrer-secret",
          "X-Forwarded-For": "192.0.2.1",
          "CF-Connecting-IP": "192.0.2.1",
          "X-HTTP-Method-Override": "DELETE",
        },
      });
    try {
      await vi.waitFor(async () => expect((await visit("/")).status).toBe(404), { timeout: 3000 });
      const callback = await visit("/auth/callback?code=x%20y&state=test");
      expect(callback.status).toBe(200);
      expect(await callback.json()).toEqual({ query: "?code=x%20y&state=test", override: null });
      expect(callback.headers.get("Cache-Control")).toBe("no-store");
      expect(callback.headers.get("Location")).toBe("/after?token=redirect-secret");
      await vi.waitFor(async () => {
        const log = await Bun.file(logPath).text();
        expect(log).toContain('"uri":"/auth/callback"');
        expect(log).not.toMatch(/code=|state=test|redirect-secret|referrer-secret/);
      });
      for (const path of [
        "/admin",
        "/Auth/callback",
        "/auth/callback/",
        "/auth//callback",
        "/auth%2fcallback",
        "/auth/%63allback",
      ]) {
        const response = await visit(path);
        expect(response.status, path).toBe(404);
        expect(await response.text()).toBe("");
      }
      for (const path of [
        "/auth/callback",
        "/hooks/a",
        "/events",
        "/events/",
        "/events/foo%2fbar",
        "/events/a//b",
      ])
        expect((await visit(path, "POST")).status, path).toBe(404);
      expect((await visit("/events/a/b.json", "POST")).status).toBe(200);
      expect(seen).toEqual(["GET /auth/callback", "POST /events/a/b.json"]);
    } finally {
      edge.kill();
      await edge.exited;
      await origin.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
