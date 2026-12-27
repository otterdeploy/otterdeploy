/**
 * One attempt of one check, from this server. Every connection goes to an
 * address that was resolved and vetted first (shared/egress-policy.ts), then
 * dialled directly, so a DNS answer cannot change between the two.
 *
 * Private addresses are refused like every other tenant-supplied target. This
 * server's OWN public address is the exception, because the sites people most
 * want to watch are the ones deployed here: it may be reached on 80 and 443
 * only, which is what the rest of the internet can reach too.
 */
import type { LookupAddress } from "node:dns";

import {
  EgressPolicyError,
  egressFetch,
  fixedLookup,
  EGRESS_USER_AGENT,
  type PinnedRequest,
  type RawEgressResponse,
  resolveEgressAddresses,
} from "@otterdeploy/shared/egress-policy";
import { type CheckProtocol, type CheckState } from "@otterdeploy/shared/monitoring";
import { TimeoutError, withTimeout } from "@otterdeploy/shared/promise";
import { Temporal } from "@otterdeploy/shared/temporal";
import { Result } from "better-result";
import { resolve4, resolve6 } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tcpConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

export interface ProbeTarget {
  protocol: CheckProtocol;
  target: string;
  timeoutMs: number;
}

export interface ProbePolicy {
  /** This server's own public addresses. */
  ownAddresses: readonly string[];
  /** Operator-approved private addresses (OTTERDEPLOY_EGRESS_ALLOWLIST). */
  allowAddresses: Iterable<string>;
}

export interface ProbeOutcome {
  /** `unknown` only when the check cannot be run at all. */
  state: CheckState;
  latencyMs: number | null;
  message: string | null;
}

/** A certificate this close to expiry needs somebody's attention. */
export const CERT_WARNING_DAYS = 14;
const PUBLIC_PORTS = new Set([80, 443]);

const elapsedSince = (start: number): number => Math.max(0, Math.round(performance.now() - start));

function assertPortAllowed(address: string, port: number, policy: ProbePolicy): void {
  if (policy.ownAddresses.includes(address) && !PUBLIC_PORTS.has(port)) {
    throw new EgressPolicyError("Only ports 80 and 443 of this server can be checked.");
  }
}

function portOf(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

/** Nothing came back in time. */
class NoAnswerError extends Error {}

/** Reject after `timeoutMs`, whatever the socket does or fails to report. */
function withDeadline<T>(
  timeoutMs: number,
  run: (settle: { ok: (value: T) => void; fail: (error: Error) => void }) => () => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let dispose: (() => void) | undefined;
    const finish = (end: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      end();
      dispose?.();
    };
    const timer = setTimeout(() => finish(() => reject(new NoAnswerError())), timeoutMs);
    dispose = run({
      ok: (value) => finish(() => resolve(value)),
      fail: (error) => finish(() => reject(error)),
    });
  });
}

/** Status line and headers only: a check never downloads the page. */
function headersOnly(policy: ProbePolicy): PinnedRequest {
  return (url, address, init, timeoutMs) => {
    assertPortAllowed(address.address, portOf(url), policy);
    return withDeadline<RawEgressResponse>(timeoutMs, ({ ok, fail }) => {
      const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = transport(
        url,
        {
          agent: false,
          method: init.method ?? "GET",
          headers: { "user-agent": EGRESS_USER_AGENT, accept: "*/*" },
          lookup: fixedLookup(address),
        },
        (res) => {
          ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.alloc(0) });
        },
      );
      req.on("error", fail);
      // Bun can drop a connect failure without an `error`; the close is then the only sign.
      req.on("close", () => fail(new Error("The connection closed before any answer")));
      req.end();
      return () => req.destroy();
    });
  };
}

async function probeHttp(input: ProbeTarget, policy: ProbePolicy): Promise<ProbeOutcome> {
  const start = performance.now();
  const response = await egressFetch(
    input.target,
    {},
    {
      allowHttp: true,
      timeoutMs: input.timeoutMs,
      allowAddresses: policy.allowAddresses,
      request: headersOnly(policy),
    },
  );
  const latencyMs = elapsedSince(start);
  return response.status >= 200 && response.status < 400
    ? { state: "up", latencyMs, message: null }
    : { state: "down", latencyMs: null, message: `Answered HTTP ${response.status}` };
}

interface HostPort {
  host: string;
  port: number;
}

function hostPort(target: string, defaultPort: number): HostPort {
  const [host = "", port] = target.toLowerCase().split(":");
  return { host, port: port === undefined ? defaultPort : Number(port) };
}

async function vetted({ host, port }: HostPort, policy: ProbePolicy): Promise<LookupAddress> {
  const [address] = await resolveEgressAddresses(new URL(`https://${host}`), {
    allowAddresses: policy.allowAddresses,
  });
  assertPortAllowed(address.address, port, policy);
  return address;
}

const closeSocket = (socket: Socket) => () => {
  // A late reset on a socket we are done with is nobody's problem.
  socket.on("error", () => undefined);
  socket.destroy();
};

async function probeTcp(input: ProbeTarget, policy: ProbePolicy): Promise<ProbeOutcome> {
  const target = hostPort(input.target, 0);
  const address = await vetted(target, policy);
  const start = performance.now();
  await withDeadline<void>(input.timeoutMs, ({ ok, fail }) => {
    const socket = tcpConnect({ host: address.address, port: target.port });
    socket.once("connect", () => ok());
    socket.once("error", fail);
    socket.once("close", () => fail(new Error("The connection was closed")));
    return closeSocket(socket);
  });
  return { state: "up", latencyMs: elapsedSince(start), message: null };
}

interface PeerCertificate {
  validTo: string;
  problem: string | null;
}

function readCertificate(socket: TLSSocket): PeerCertificate {
  const problem = socket.authorizationError;
  return {
    validTo: socket.getPeerCertificate().valid_to,
    problem: socket.authorized ? null : String(problem ?? "not trusted"),
  };
}

/** What a certificate's end date means for the check. Exported for its test. */
export function certificateOutcome(
  certificate: PeerCertificate,
  latencyMs: number,
  nowMs: number,
): ProbeOutcome {
  if (certificate.problem !== null) {
    return {
      state: "down",
      latencyMs: null,
      message: `The certificate is not valid: ${certificate.problem}`,
    };
  }
  const daysLeft = Math.floor((Date.parse(certificate.validTo) - nowMs) / 86_400_000);
  if (daysLeft >= CERT_WARNING_DAYS) return { state: "up", latencyMs, message: null };
  return {
    state: "degraded",
    latencyMs,
    message: `The certificate expires in ${daysLeft} ${daysLeft === 1 ? "day" : "days"}`,
  };
}

async function probeTls(input: ProbeTarget, policy: ProbePolicy): Promise<ProbeOutcome> {
  const target = hostPort(input.target, 443);
  const address = await vetted(target, policy);
  const start = performance.now();
  const certificate = await withDeadline<PeerCertificate>(input.timeoutMs, ({ ok, fail }) => {
    const socket = tlsConnect({
      host: address.address,
      port: target.port,
      servername: target.host,
      // Judged below instead, so an expired certificate says so.
      rejectUnauthorized: false,
    });
    socket.once("secureConnect", () => ok(readCertificate(socket)));
    socket.once("error", fail);
    socket.once("close", () => fail(new Error("The connection was closed")));
    return closeSocket(socket);
  });
  return certificateOutcome(
    certificate,
    elapsedSince(start),
    Temporal.Now.instant().epochMilliseconds,
  );
}

async function probeDns(input: ProbeTarget): Promise<ProbeOutcome> {
  const host = input.target.toLowerCase();
  const start = performance.now();
  const answers = await withDeadline<number>(input.timeoutMs, ({ ok, fail }) => {
    Promise.allSettled([resolve4(host), resolve6(host)]).then(
      (families) =>
        ok(families.reduce((n, f) => n + (f.status === "fulfilled" ? f.value.length : 0), 0)),
      fail,
    );
    return () => undefined;
  });
  return answers > 0
    ? { state: "up", latencyMs: elapsedSince(start), message: null }
    : { state: "down", latencyMs: null, message: "The name has no address records" };
}

function run(input: ProbeTarget, policy: ProbePolicy): Promise<ProbeOutcome> {
  switch (input.protocol) {
    case "http":
      return probeHttp(input, policy);
    case "tcp":
      return probeTcp(input, policy);
    case "tls":
      return probeTls(input, policy);
    case "dns":
      return probeDns(input);
  }
}

/** Every way an attempt can run out of time: ours, the request's, or the name lookup's. */
const ranOutOfTime = (error: Error): boolean =>
  error instanceof NoAnswerError ||
  error instanceof TimeoutError ||
  (error instanceof EgressPolicyError && /timed out/i.test(error.message));

/** Run one attempt. Never throws: a failure is an outcome with its reason. */
export async function probe(input: ProbeTarget, policy: ProbePolicy): Promise<ProbeOutcome> {
  const result = await Result.tryPromise({
    // Name lookups have no deadline of their own; this one covers them.
    try: () => withTimeout(run(input, policy), input.timeoutMs + 1_000, "check"),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
  if (result.isOk()) return result.value;
  const refused = result.error instanceof EgressPolicyError && result.error.kind === "denied";
  return {
    state: refused ? "unknown" : "down",
    latencyMs: null,
    // The limit somebody set, not what was left of it when this step began.
    message: ranOutOfTime(result.error)
      ? `No answer within ${input.timeoutMs / 1_000}s`
      : result.error.message.slice(0, 300),
  };
}
