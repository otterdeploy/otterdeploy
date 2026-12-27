/** Real sockets on loopback, which the policy only allows because each test says so. */
import { createServer as createHttp } from "node:http";
import { type AddressInfo, createServer as createTcp, type Server } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { certificateOutcome, probe, type ProbePolicy } from "../probe";

const local: ProbePolicy = { ownAddresses: [], allowAddresses: ["127.0.0.1"] };
const strict: ProbePolicy = { ownAddresses: [], allowAddresses: [] };

const listen = (server: Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address: AddressInfo | string | null = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });

const http = createHttp((req, res) => {
  if (req.url === "/moved") return res.writeHead(302, { location: "/ok" }).end();
  if (req.url === "/slow") return undefined;
  if (req.url === "/broken") return res.writeHead(503).end("private detail");
  // A body that never ends: a check must not wait for it.
  res.writeHead(200, { "content-length": "99999999" });
  return res.write("hello");
});
const tcp = createTcp((socket) => socket.end());
let httpPort = 0;
let tcpPort = 0;

beforeAll(async () => {
  httpPort = await listen(http);
  tcpPort = await listen(tcp);
});
afterAll(() => {
  http.closeAllConnections();
  http.close();
  tcp.close();
});

const web = (path: string, policy = local, timeoutMs = 2_000) =>
  probe({ protocol: "http", target: `http://127.0.0.1:${httpPort}${path}`, timeoutMs }, policy);

describe("http", () => {
  it("is up on the headers alone, following redirects", async () => {
    expect(await web("/ok")).toMatchObject({ state: "up", message: null });
    expect(await web("/moved")).toMatchObject({ state: "up" });
  });

  it("is down on an error status, and says which without the body", async () => {
    expect(await web("/broken")).toEqual({
      state: "down",
      latencyMs: null,
      message: "Answered HTTP 503",
    });
  });

  it("is down when nothing answers in time", async () => {
    const slow = await web("/slow", local, 300);
    expect(slow).toEqual({ state: "down", latencyMs: null, message: "No answer within 0.3s" });
  });
});

describe("what may be reached", () => {
  it("never dials a private address: the check is unknown, not down", async () => {
    const refused = await web("/ok", strict);
    expect(refused.state).toBe("unknown");
    expect(refused.message).toMatch(/non-public/);
    const port = await probe(
      { protocol: "tcp", target: `localhost:${tcpPort}`, timeoutMs: 1_000 },
      strict,
    );
    expect(port.state).toBe("unknown");
  });

  it("reaches this server's own address on 80 and 443 only", async () => {
    const own: ProbePolicy = { ownAddresses: ["127.0.0.1"], allowAddresses: ["127.0.0.1"] };
    const refused = await web("/ok", own);
    expect(refused).toMatchObject({ state: "unknown" });
    expect(refused.message).toMatch(/80 and 443/);
    // Allowed by policy; whether something listens there is another matter.
    const allowed = await probe(
      { protocol: "http", target: "http://127.0.0.1/", timeoutMs: 1_000 },
      own,
    );
    expect(allowed.message ?? "").not.toMatch(/80 and 443/);
  });
});

describe("tcp", () => {
  const target = (port: number) =>
    probe({ protocol: "tcp", target: `127.0.0.1:${port}`, timeoutMs: 1_000 }, local);

  it("is up when the port accepts, down when it refuses", async () => {
    expect(await target(tcpPort)).toMatchObject({ state: "up" });
    expect(await target(1)).toMatchObject({ state: "down" });
  });
});

describe("tls certificates", () => {
  const now = Date.UTC(2026, 11, 27);
  const until = (days: number) => ({
    validTo: new Date(now + days * 86_400_000).toUTCString(),
    problem: null,
  });

  it("warns before expiry and fails once it is not trusted", () => {
    expect(certificateOutcome(until(60), 12, now)).toMatchObject({ state: "up", latencyMs: 12 });
    expect(certificateOutcome(until(5), 12, now)).toMatchObject({
      state: "degraded",
      message: "The certificate expires in 5 days",
    });
    expect(
      certificateOutcome({ ...until(-1), problem: "CERT_HAS_EXPIRED" }, 12, now),
    ).toMatchObject({ state: "down", message: "The certificate is not valid: CERT_HAS_EXPIRED" });
  });
});
