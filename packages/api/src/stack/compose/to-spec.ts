/**
 * Map a normalized compose service → the platform's `SwarmServiceSpec`, the
 * same shape the single-service deploy path consumes. The deploy orchestrator
 * (`swarm/compose.ts`) calls this per service and feeds each spec to
 * `provisionSwarmService`, so a compose stack reuses the entire existing deploy
 * primitive. See docs/designs/compose.md.
 *
 * Intra-stack DNS: each service's `internalHostname` is its bare compose name,
 * so `depends_on` peers reach it at `http://<name>` over the project overlay
 * network: exactly as compose promises. Named volumes are namespaced by stack
 * so two stacks with a `data` volume don't collide.
 */
import type { SpecMount, SwarmServiceRestart, SwarmServiceSpec } from "../../swarm";
import type { ParsedComposeService } from "./types";

import { PLATFORM } from "../../constants";
import { allowedHostBind, type HostBindGrants } from "../../lib/host-binds";

export interface ComposeSpecContext {
  resourceId: string;
  projectSlug: string;
  /** Stack namespace: prefixes swarm service + volume names. */
  stackName: string;
  /** Fully-resolved env for THIS service (project cascade + ${refs}). */
  resolvedEnv: Record<string, string>;
  /** Concrete image to run. The built tag for `build:` services. */
  image: string;
  deploymentId?: string | null;
  forceUpdateCounter: number;
  /** The stack's install-admin host-bind grants. Omitted = none,
   *  so a listed path like the docker socket is dropped. */
  hostBindGrants?: HostBindGrants;
}

/**
 * Swarm service name for a compose sub-service. The single source of truth for
 * the naming, used both at deploy (here) and by the live-task query that maps
 * swarm tasks back to their compose sub-service.
 *
 * The prefix is what makes the result a *minted* identity: a bare
 * `${stack}-${service}` is indistinguishable from any other alias on the
 * overlay network, so `caddy/route-validation.ts` cannot tell a legitimate
 * upstream from an arbitrary container a tenant asked to proxy to. It is the
 * same `od-` every other swarm service carries. One convention, and the short
 * form leaves room under Docker's 63-char cap for `${stack}-${service}`.
 */
export function composeSwarmServiceName(stackName: string, serviceName: string): string {
  return sanitize(`${PLATFORM.service.serviceNamePrefix}${stackName}-${serviceName}`).slice(0, 63);
}

export function composeServiceToSpec(
  svc: ParsedComposeService,
  ctx: ComposeSpecContext,
): SwarmServiceSpec {
  const serviceName = composeSwarmServiceName(ctx.stackName, svc.name);
  // Anonymous volumes are keyed off the *unprefixed* stack-service name on
  // purpose: the prefix exists so route validation can recognise a swarm
  // service, and folding it into volume identity would strand every existing
  // anonymous volume behind a renamed one on the next deploy.
  const volumeBase = sanitize(`${ctx.stackName}-${svc.name}`).slice(0, 63);

  return {
    resourceId: ctx.resourceId,
    resourceName: svc.name,
    projectSlug: sanitize(ctx.projectSlug),
    serviceName,
    // Bare compose name = the overlay DNS alias other services connect to.
    internalHostname: sanitize(svc.name),
    image: ctx.image,
    command: svc.command,
    entrypoint: svc.entrypoint,
    user: svc.user,
    env: ctx.resolvedEnv,
    replicas: svc.replicas,
    restart: toRestart(svc.restart),
    healthcheck: toHealthcheck(svc),
    resources: {
      cpuLimit: svc.resources.cpus ? Number(svc.resources.cpus) : null,
      memoryLimitMb: svc.resources.memoryMb ?? null,
      cpuReservation: null,
      memoryReservationMb: null,
    },
    ports: svc.ports.map((p) => ({
      containerPort: p.target,
      protocol: p.protocol,
      // We can't infer L7 from compose; assume http for tcp, raw for udp.
      appProtocol: p.protocol === "udp" ? ("tcp" as const) : ("http" as const),
    })),
    mounts: toMounts(svc, volumeBase, ctx.stackName, ctx.hostBindGrants),
    forceUpdateCounter: ctx.forceUpdateCounter,
    deploymentId: ctx.deploymentId ?? null,
  };
}

/**
 * Compose `test` → the exec ARGS the swarm spec expects. `buildServiceSpec`
 * prepends `"CMD"` itself, so we must strip compose's `CMD`/`CMD-SHELL`
 * directive and, for shell form, re-express it as `/bin/sh -c <cmd>`.
 */
function toHealthcheck(svc: ParsedComposeService): SwarmServiceSpec["healthcheck"] {
  const hc = svc.healthcheck;
  if (!hc || hc.disable || hc.test.length === 0) return null;
  const head = hc.test[0];
  if (head === "NONE") return null;
  let cmd: string[];
  if (head === "CMD") cmd = hc.test.slice(1);
  else if (head === "CMD-SHELL") cmd = ["/bin/sh", "-c", hc.test.slice(1).join(" ")];
  else cmd = hc.test; // already bare exec args
  if (cmd.length === 0) return null;
  return {
    cmd,
    intervalMs: durationMs(hc.interval) ?? 30_000,
    timeoutMs: durationMs(hc.timeout) ?? 5_000,
    retries: hc.retries ?? 3,
    startPeriodMs: durationMs(hc.startPeriod) ?? 0,
  };
}

function toRestart(r: ParsedComposeService["restart"]): SwarmServiceRestart {
  const condition = r === "no" ? "none" : r === "on-failure" ? "on-failure" : "any";
  return { condition, maxAttempts: null, delayMs: 5_000 };
}

/** Named volumes plus allowlisted host binds; tmpfs and every other bind are
 *  dropped here. Named volumes get the stack prefix; anonymous ones a stable
 *  derived name. Kept in step with `routers/compose/reconcile-map.ts#toMounts`.
 *  The two compose paths must agree on what a stack is allowed to mount. */
function toMounts(
  svc: ParsedComposeService,
  volumeBase: string,
  stackName: string,
  grants: HostBindGrants | undefined,
): SpecMount[] {
  const out: SpecMount[] = [];
  for (const v of svc.volumes) {
    if (v.type === "bind" && v.source) {
      const granted = allowedHostBind(v.source, grants);
      if (granted) {
        out.push({
          Type: "bind",
          Source: granted.source,
          Target: v.target,
          ReadOnly: granted.readOnly,
        });
      }
      continue;
    }
    if (v.type !== "volume") continue;
    const source = v.source
      ? `${stackName}-${v.source}`
      : `${volumeBase}-${sanitize(v.target).replace(/^-+/, "") || "data"}`;
    out.push({
      Type: "volume",
      Source: source,
      Target: v.target,
      ReadOnly: v.readOnly,
    });
  }
  return out;
}

const DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
const COMPOUND_DURATION = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/;

/** Compose duration ("30s", "5ms", "1m", "1h", "500us", "10ns", "1m30s") → ms. */
export function durationMs(d: string | undefined): number | undefined {
  if (!d) return undefined;
  const text = d.trim();
  if (COMPOUND_DURATION.test(text)) {
    let total = 0;
    for (const part of text.matchAll(DURATION_PART)) total += unitMs(part[1], part[2]);
    return total;
  }
  const m = text.match(/^(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)?$/);
  if (!m?.[1]) return undefined;
  return unitMs(m[1], m[2]);
}

function unitMs(amount: string | undefined, unit: string | undefined): number {
  const n = parseFloat(amount ?? "0");
  switch (unit) {
    case "ns":
      return n / 1_000_000;
    case "us":
    case "µs":
      return n / 1_000;
    case "ms":
      return n;
    case "m":
      return n * 60_000;
    case "h":
      return n * 3_600_000;
    case "s":
    default:
      return n * 1_000;
  }
}

function sanitize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
