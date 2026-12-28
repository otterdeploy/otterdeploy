import { describe, expect, it } from "vite-plus/test";

import { parseCompose } from "../parse";

function ok(yaml: string) {
  const r = parseCompose(yaml);
  if (r.isErr()) throw new Error(`expected ok, got: ${r.error.message}`);
  return r.value;
}

describe("parseCompose", () => {
  it("parses a realistic multi-service file", () => {
    const c = ok(`
services:
  app:
    image: ghcr.io/acme/app:latest
    ports: ["3000:3000"]
    depends_on: [postgres, redis]
    environment:
      DATABASE_URL: postgres://db
      DEBUG: "1"
    deploy:
      replicas: 2
      resources:
        limits: { cpus: "0.5", memory: 512M }
  postgres:
    image: postgres:16
    volumes: ["pgdata:/var/lib/postgresql/data"]
    environment:
      - POSTGRES_PASSWORD=secret
  redis:
    image: redis:7-alpine

volumes:
  pgdata:
`);
    expect(c.services.map((s) => s.name).sort()).toEqual(["app", "postgres", "redis"]);
    const app = c.services.find((s) => s.name === "app");
    if (!app) throw new Error("expected an app service");
    expect(app.image).toBe("ghcr.io/acme/app:latest");
    expect(app.ports).toEqual([{ target: 3000, published: 3000, protocol: "tcp" }]);
    expect(app.dependsOn).toEqual(["postgres", "redis"]);
    expect(app.env).toEqual({ DATABASE_URL: "postgres://db", DEBUG: "1" });
    expect(app.replicas).toBe(2);
    expect(app.resources).toEqual({ cpus: "0.5", memoryMb: 512 });

    const pg = c.services.find((s) => s.name === "postgres");
    if (!pg) throw new Error("expected a postgres service");
    expect(pg.env).toEqual({ POSTGRES_PASSWORD: "secret" }); // array form
    expect(pg.volumes).toEqual([
      { type: "volume", source: "pgdata", target: "/var/lib/postgresql/data", readOnly: false },
    ]);
    expect(c.volumeNames).toEqual(["pgdata"]);
  });

  it("normalizes port spellings", () => {
    const c = ok(`
services:
  a:
    image: x
    ports:
      - "8080:80/udp"
      - "127.0.0.1:9090:90"
      - 3000
      - { target: 7000, published: 17000, protocol: tcp }
`);
    const a = c.services[0];
    if (!a) throw new Error("expected a service");
    expect(a.ports).toEqual([
      { target: 80, published: 8080, protocol: "udp" },
      { target: 90, published: 9090, protocol: "tcp" },
      { target: 3000, protocol: "tcp" },
      { target: 7000, published: 17000, protocol: "tcp" },
    ]);
    expect(c.warnings.some((w) => w.includes("host IP"))).toBe(true);
  });

  // A port the parser cannot read is dropped, and a dropped port is invisible
  // in a way a wrong one is not: the stack applies clean and the traffic simply
  // never arrives. The warning is the only thing standing between that and an
  // operator debugging their image.
  it("warns rather than silently dropping a port it cannot parse", () => {
    const c = ok(`
services:
  sip:
    image: livekit/sip:v1.11.0
    ports:
      - "5060:5060/udp"
      - "10000-20000/udp"
      - "http/tcp"
`);
    const sip = c.services[0];
    if (!sip) throw new Error("expected a service");
    // The readable entry still lands; only the unreadable ones drop.
    expect(sip.ports).toEqual([{ target: 5060, published: 5060, protocol: "udp" }]);

    const range = c.warnings.find((w) => w.includes("10000-20000"));
    expect(range, "a dropped port range must warn").toBeDefined();
    // Named as a RANGE, not as "not a number": the operator's next move is to
    // find the upstream's single-port option, and the message has to point there.
    expect(range).toContain("port range");
    expect(range).toContain("single port");

    const nonNumeric = c.warnings.find((w) => w.includes('"http/tcp"'));
    expect(nonNumeric, "a non-numeric port must warn too").toBeDefined();
    expect(nonNumeric).toContain("is not a number");
  });

  it("classifies build services and word-splits a string command", () => {
    const c = ok(`
services:
  web:
    build: ./web
    command: node server.js
  api:
    build:
      context: ./api
      dockerfile: Dockerfile.prod
      args: { NODE_ENV: production }
    image: registry/api:cached
`);
    const web = c.services.find((s) => s.name === "web");
    if (!web) throw new Error("expected a web service");
    expect(web.image).toBeNull();
    expect(web.build).toEqual({ context: "./web" });
    // Word-split, NOT `/bin/sh -c`: see command-string.ts. This assertion
    // used to encode the wrapper, which is how the Authentik restart loop
    // shipped with a green suite.
    expect(web.command).toEqual(["node", "server.js"]);
    const api = c.services.find((s) => s.name === "api");
    if (!api) throw new Error("expected an api service");
    expect(api.build).toEqual({
      context: "./api",
      dockerfile: "Dockerfile.prod",
      args: { NODE_ENV: "production" },
    });
    expect(api.image).toBe("registry/api:cached");
  });

  it("reads build args in both spellings, and keeps an arg without a value apart", () => {
    const build = (args: string) =>
      ok(`services:\n  web:\n    build:\n      context: .\n      args:\n${args}`).services[0]
        ?.build;
    const map = build(`
        PLAIN: "a=b=c"
        NUMBER: 24
        FLAG: true
        BLANK: ""
        REF: \${API_URL:-https://example.com}
        BARE:
`);
    const list = build(`
        - PLAIN=a=b=c
        - NUMBER=24
        - FLAG=true
        - BLANK=
        - REF=\${API_URL:-https://example.com}
        - BARE
`);
    expect(map).toEqual({
      context: ".",
      args: {
        PLAIN: "a=b=c",
        NUMBER: "24",
        FLAG: "true",
        BLANK: "",
        REF: "${API_URL:-https://example.com}",
      },
      // Not `BARE: ""`: the Dockerfile's default has to survive it.
      passthroughArgs: ["BARE"],
    });
    expect(list).toEqual(map);
  });

  it("merges build args across `extends`, whichever way each side spells them", () => {
    const c = ok(`
services:
  base:
    build:
      context: .
      args: [SHARED=base, KEPT=1, BARE]
  web:
    extends: { service: base }
    build:
      args: { SHARED: web }
`);
    expect(c.services.find((s) => s.name === "web")?.build).toEqual({
      context: ".",
      args: { SHARED: "web", KEPT: "1" },
      passthroughArgs: ["BARE"],
    });
  });

  it("records host bind mounts (resolved to the materialized tree at deploy)", () => {
    const c = ok(`
services:
  a:
    image: x
    volumes:
      - "./src:/app"
      - "/etc/hosts:/etc/hosts:ro"
      - "named:/data"
`);
    const a = c.services[0];
    if (!a) throw new Error("expected a service");
    expect(a.volumes).toEqual([
      { type: "bind", source: "./src", target: "/app", readOnly: false },
      { type: "bind", source: "/etc/hosts", target: "/etc/hosts", readOnly: true },
      { type: "volume", source: "named", target: "/data", readOnly: false },
    ]);
    // Binds are no longer dropped, so no bind-mount warnings.
    expect(c.warnings.filter((w) => w.includes("bind mount")).length).toBe(0);
  });

  it("maps restart and healthcheck", () => {
    const c = ok(`
services:
  a:
    image: x
    restart: unless-stopped
    healthcheck:
      test: curl -f http://localhost/health
      interval: 10s
      retries: 5
  b:
    image: y
    deploy:
      restart_policy:
        condition: on-failure
`);
    const a = c.services.find((s) => s.name === "a");
    if (!a) throw new Error("expected an a service");
    expect(a.restart).toBe("unless-stopped");
    expect(a.healthcheck).toEqual({
      test: ["CMD-SHELL", "curl -f http://localhost/health"],
      interval: "10s",
      retries: 5,
    });
    const b = c.services.find((s) => s.name === "b");
    if (!b) throw new Error("expected a b service");
    expect(b.restart).toBe("on-failure");
  });

  it("captures the top-level project name", () => {
    expect(ok("name: paperhouse\nservices:\n  a:\n    image: x").name).toBe("paperhouse");
    expect(ok("services:\n  a:\n    image: x").name).toBeNull();
  });

  it("reports a line for a YAML syntax error", () => {
    const r = parseCompose(`services:\n  app:\n    ports: ["80:80"\n`);
    if (r.isOk()) throw new Error("expected a parse error");
    expect(typeof r.error.line).toBe("number");
    expect(r.error.line).toBeGreaterThan(0);
  });

  it("rejects broken files", () => {
    expect(parseCompose("::: not yaml :::").isErr()).toBe(true);
    expect(parseCompose("name: nope").isErr()).toBe(true); // no services
    expect(parseCompose("services:\n  a:\n    command: x").isErr()).toBe(true); // no image/build
  });

  it("parses memory units to MB", () => {
    const c = ok(`
services:
  a:
    image: x
    deploy:
      resources:
        limits: { memory: 1g }
`);
    const a = c.services[0];
    if (!a) throw new Error("expected a service");
    expect(a.resources.memoryMb).toBe(1024);
  });

  // Labels are surfaced because the platform reads `otterdeploy.*` keys off
  // them for facts compose has no field for (today: whether the edge must
  // dial the service over h2c because it speaks gRPC).
  it("normalizes labels from the map form", () => {
    const c = ok(`
services:
  proxy:
    image: caddy:2-alpine
    labels:
      otterdeploy.upstream.protocol: h2c
      traefik.enable: false
`);
    expect(c.services[0]?.labels).toEqual({
      "otterdeploy.upstream.protocol": "h2c",
      "traefik.enable": "false",
    });
  });

  // Compose accepts `KEY=value` list form too, and half the ecosystem writes
  // it that way (every Traefik example does). Reading only the map form would
  // make the same label work or not depending on how it was spelled.
  it("normalizes labels from the list form, including a bare key", () => {
    const c = ok(`
services:
  proxy:
    image: caddy:2-alpine
    labels:
      - otterdeploy.upstream.protocol=h2c
      - com.example.marker
      - com.example.pair=a=b
`);
    expect(c.services[0]?.labels).toEqual({
      "otterdeploy.upstream.protocol": "h2c",
      "com.example.marker": "",
      // Only the FIRST `=` separates; the value keeps its own.
      "com.example.pair": "a=b",
    });
  });

  it("gives a service with no labels an empty map, not undefined", () => {
    const c = ok(`
services:
  app:
    image: nginx
`);
    expect(c.services[0]?.labels).toEqual({});
  });

  it("reads stop_grace_period and stop_signal, and leaves them null when absent", () => {
    const c = ok(`
services:
  db:
    image: postgres:17
    stop_grace_period: 1m30s
    stop_signal: sigint
  plain:
    image: redis:7
  odd:
    image: redis:7
    stop_signal: "not a signal!"
    stop_grace_period: 20
`);
    const by = (n: string) => c.services.find((s) => s.name === n);
    expect(by("db")).toMatchObject({ stopGracePeriod: "1m30s", stopSignal: "SIGINT" });
    expect(by("plain")).toMatchObject({ stopGracePeriod: null, stopSignal: null });
    // junk is ignored, not carried into docker where it would fail the create
    expect(by("odd")).toMatchObject({ stopGracePeriod: null, stopSignal: null });
  });
});
