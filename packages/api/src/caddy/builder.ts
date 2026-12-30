import type { RoutePolicy } from "@otterdeploy/shared/route-policy";

import { DEFAULT_ROUTE_POLICY, routePolicySchema } from "@otterdeploy/shared/route-policy";

import type { CrowdsecConfig, ProxyRouteInput } from "./types";

import { customDirectiveLines } from "./custom-directives";
import { buildGlobalBlock } from "./global-block";
import { buildLayer4Block, buildLayer4SiteBlocks, sanitizeMatcherName } from "./layer4";
import { publicPathLines, publicPathLogFormat } from "./public-paths";
import { assertSafeRoute } from "./route-validation";

// Re-exported so existing `./builder` import sites keep working after the
// layer4 fragments moved to ./layer4.
export { buildLayer4Block, sanitizeMatcherName };
// Re-exported so the many `./builder` import sites keep working after the
// shared shapes moved to ./types to break a builder <-> global-block cycle.
export type { CrowdsecConfig, ProxyRouteInput } from "./types";

/** Reserved, ungated path prefix on every protected deployment domain.
 *  The cross-domain auth handoff callback lands here and is proxied to the
 *  control plane (the only place that can Set-Cookie for the deployment
 *  domain). `.well-known` per RFC 8615; we intercept only this subtree so
 *  the app's other `.well-known/*` paths fall through untouched. */
export const RESERVED_AUTH_PREFIX = "/.well-known/otterdeploy";

/** Control-plane path the forward_auth subrequest hits. */
const DEPLOY_AUTHZ_PATH = "/api/internal/deploy-authz";

/** Fallback control-plane upstream Caddy proxies auth subrequests to when
 *  the reconcile layer doesn't supply one. Dev default: Caddy runs in a
 *  container and reaches the host-run server via host.docker.internal.
 *  Production (Swarm) passes the real service DNS via reconcile options. */
export const DEFAULT_AUTHZ_UPSTREAM = "host.docker.internal:3000";

interface HttpBlockOptions {
  /** host:port Caddy proxies forward_auth + reserved-path requests to. */
  authzUpstream?: string;
  /** host:port the per-site access log streams to (Caddy `output net`).
   *  When set, every HTTP site emits structured JSON access logs to the
   *  control-plane edge-log sink. Absent ⇒ no access logging (and existing
   *  callers/tests are unaffected). See packages/api/src/edge-logs. */
  edgeLogSink?: string;
  /** When true, emit the `crowdsec` IP-reputation handler on the site. The
   *  matching global `crowdsec { … }` app config + `order crowdsec first`
   *  are emitted by buildCaddyfile. Identity-blind. Runs before
   *  forward_auth. See docs/designs/deployment-protection.md §10. */
  crowdsec?: boolean;
}

/** Global-block lines for the CrowdSec bouncer app: `order crowdsec first`
 *  so the per-site handler runs ahead of forward_auth/reverse_proxy, plus
 *  the LAPI connection. Emitted once, in the global options block. */
export function crowdsecGlobalLines(cfg: CrowdsecConfig): string[] {
  return [
    "\torder crowdsec first",
    "\tcrowdsec {",
    `\t\tapi_url ${cfg.apiUrl}`,
    `\t\tapi_key ${cfg.apiKey}`,
    "\t}",
  ];
}

/** Global-block lines for the operational log plane (Phase 3): ship Caddy's
 *  default logger (TLS/ACME lifecycle, reverse_proxy errors, config events) to
 *  the same edge-log sink as the per-site access logs. The two use different
 *  loggers, so access logs are NOT duplicated here. See edge-logs/ingest.ts
 *  for the access-vs-event split. */
export function edgeLogGlobalLines(sink: string): string[] {
  return ["\tlog {", `\t\toutput net ${sink}`, "\t\tformat json", "\t}"];
}

/** Mirror every site's access logs to a rolled JSON file for the CrowdSec
 *  agent to parse (http scenarios: brute force, CVE probes, crawlers). A
 *  single global capture logger: `include http.log.access` matches every
 *  per-site access logger, so no site block changes. The file lands on the
 *  shared `otterdeploy-caddy-logs` volume the agent reads read-only; see the
 *  crowdsec service's acquis config in docker-compose.yml. */
export function crowdsecAccessFileLines(): string[] {
  return [
    "\tlog crowdsec-access {",
    "\t\tinclude http.log.access",
    "\t\toutput file /var/log/caddy/access.json {",
    "\t\t\troll_size 20MiB",
    "\t\t\troll_keep 2",
    "\t\t}",
    "\t\tformat json",
    "\t}",
  ];
}

/** Single source of truth for the global block. ACME registration email
 *  is required by Let's Encrypt for any non-internal cert; omitted when
 *  no usesAcme route exists so a pure-internal install doesn't need to
 *  configure an email. */
export interface CaddyfileOptions {
  adminBind?: string;
  acmeEmail?: string | null;
}

function hstsValue(policy: RoutePolicy): string | null {
  if (policy.hsts === "off") return null;
  if (policy.hsts === "one-year") return "max-age=31536000";
  if (policy.hsts === "one-year-subdomains") return "max-age=31536000; includeSubDomains";
  return "max-age=31536000; includeSubDomains; preload";
}

function policyHeaderLines(policy: RoutePolicy): string[] {
  const headers: Array<[string, string | null]> = [
    ["Strict-Transport-Security", hstsValue(policy)],
    ["X-Content-Type-Options", policy.contentTypeNosniff ? "nosniff" : null],
    ["X-Frame-Options", policy.frameOptions === "off" ? null : policy.frameOptions.toUpperCase()],
    ["Referrer-Policy", policy.referrerPolicy === "off" ? null : policy.referrerPolicy],
    ["Content-Security-Policy", policy.contentSecurityPolicy],
  ];
  const configured = headers.filter((entry): entry is [string, string] => entry[1] !== null);
  if (configured.length === 0) return [];
  return [
    "\theader {",
    ...configured.map(([name, value]) => `\t\t${name} ${JSON.stringify(value)}`),
    "\t}",
  ];
}

/** The policy a route's jsonb actually yields. A row that fails the schema
 *  (hand-edited, or written before a field existed and since gone stale)
 *  falls back to the default rather than taking the whole edge config down. */
function policyOf(input: unknown): RoutePolicy {
  const parsed = routePolicySchema.safeParse(input);
  return parsed.success ? parsed.data : DEFAULT_ROUTE_POLICY;
}

/**
 * The upstream address, carrying the scheme the policy asks for.
 *
 * `h2c://` is the whole reason this is not just string interpolation: a gRPC
 * backend needs HTTP/2 cleartext, and Caddy's default upstream transport is
 * HTTP/1.1, so without the scheme the request is downgraded at the edge and
 * gRPC fails before it ever reaches the upstream.
 */
function upstreamOf(route: ProxyRouteInput): string {
  const scheme = policyOf(route.routePolicy).upstreamProtocol === "h2c" ? "h2c://" : "";
  return `${scheme}${route.upstreamVip ?? route.upstreamHost}:${route.upstreamPort}`;
}

function routePolicyLines(input: unknown): string[] {
  const policy = policyOf(input);
  const lines: string[] = [];
  if (policy.compression === "gzip") lines.push("\tencode gzip");
  if (policy.compression === "zstd") lines.push("\tencode zstd");
  if (policy.compression === "gzip-zstd") lines.push("\tencode zstd gzip");
  if (policy.maxRequestBodyMb !== null) {
    lines.push("\trequest_body {", `\t\tmax_size ${policy.maxRequestBodyMb}MB`, "\t}");
  }
  lines.push(...policyHeaderLines(policy));
  return lines;
}

/**
 * What a visitor gets while nothing answers behind the route.
 *
 * A route is published when the service is exposed, which for a git service
 * is before its first build finishes, so for the length of that build every
 * request died on a dial error and Caddy answered a bare, empty 502. A 502
 * says "the gateway is broken"; the truth is "nothing is listening yet", which
 * is a 503 with a Retry-After and a sentence saying so.
 *
 * Only errors Caddy raises itself reach `handle_errors`: an upstream that is up
 * and answers its own 502 is passed through untouched, so an application's
 * real failures still read as theirs. A route whose operator wrote their own
 * `handle_errors` keeps it alone; theirs is the page they chose.
 */
export const UNAVAILABLE_BODY =
  "Nothing is answering at {http.request.host} yet. If this service was just deployed, it is still building or starting. Try again in a moment.";

function unavailableLines(customDirectives: string | null | undefined): string[] {
  if (customDirectives && /(^|\n)\s*handle_errors\b/.test(customDirectives)) return [];
  return [
    "\thandle_errors 502 503 {",
    "\t\theader Retry-After 10",
    "\t\theader Cache-Control no-store",
    `\t\trespond ${JSON.stringify(UNAVAILABLE_BODY)} 503`,
    "\t}",
  ];
}

export function buildHttpBlock(route: ProxyRouteInput, options: HttpBlockOptions = {}): string {
  assertSafeRoute(route);
  const lines = [`${route.domain} {`];
  // Operator-uploaded cert wins over both ACME and `tls internal`: Caddy
  // serves exactly this pair and never tries to manage the domain itself.
  if (route.customCert) {
    lines.push(`\ttls ${route.customCert.certPath} ${route.customCert.keyPath}`);
  } else if (!route.usesAcme) {
    // Pre-Phase-2 the global `local_certs` covered everything; now we
    // emit per-site `tls internal` for any route that hasn't earned ACME
    // so the global block can drop `local_certs` (which conflicts with
    // ACME issuance).
    lines.push("\ttls internal");
  }

  // Structured access logging → the edge-log sink (live tail + metrics).
  if (options.edgeLogSink) {
    lines.push("\tlog {");
    lines.push(`\t\toutput net ${options.edgeLogSink}`);
    if (route.publicRoutes !== undefined) lines.push(...publicPathLogFormat);
    else lines.push("\t\tformat json");
    lines.push("\t}");
    // Append the chosen reverse_proxy upstream to each access-log entry: the
    // placeholder resolves at log-write time (after the proxy dials), so the
    // edge-log parser can populate the `upstream` field. Empty for static /
    // non-proxied responses.
    lines.push("\tlog_append upstream {http.reverse_proxy.upstream.hostport}");
    // Generate a request id: returned to the client + logged (resp_headers)
    // and forwarded to the app for end-to-end tracing.
    lines.push("\theader X-Request-Id {http.request.uuid}");
    lines.push("\trequest_header X-Request-Id {http.request.uuid}");
  }

  // CrowdSec IP-reputation gate: runs first (global `order crowdsec first`),
  // before forward_auth. Identity-blind: blocks banned IPs with 403.
  if (options.crowdsec) {
    lines.push("\tcrowdsec");
  }

  if (route.publicRoutes !== undefined) {
    lines.push(...publicPathLines(route.publicRoutes, upstreamOf(route)), "}");
    return lines.join("\n");
  }

  if (route.protected) {
    const authzUpstream = options.authzUpstream ?? DEFAULT_AUTHZ_UPSTREAM;
    // Ungated reserved-path handle FIRST: the auth-handoff callback must
    // run on this domain (to Set-Cookie for it) and must not be gated by
    // the very wall it exists to satisfy.
    lines.push(`\thandle ${RESERVED_AUTH_PREFIX}/* {`);
    lines.push(`\t\treverse_proxy ${authzUpstream}`);
    lines.push("\t}");
    // Everything else: forward_auth gate, then the app. forward_auth
    // copies the request (incl. Cookie) to the control plane; 2xx ⇒
    // proceed, any other status (e.g. 302 → login) ⇒ relayed to the
    // browser. The domain is baked into the uri so the endpoint never
    // trusts a client-set header for *which* deployment.
    lines.push("\thandle {");
    // Strip any client-supplied identity headers BEFORE the gate. copy_headers
    // only overwrites headers the auth response actually sets; on the
    // share/bypass/guest paths it doesn't set Remote-User, so without this an
    // attacker could inject one and spoof identity to the backend app.
    lines.push("\t\trequest_header -Remote-User");
    lines.push("\t\trequest_header -Remote-Email");
    lines.push(`\t\tforward_auth ${authzUpstream} {`);
    lines.push(`\t\t\turi ${DEPLOY_AUTHZ_PATH}?domain=${encodeURIComponent(route.domain)}`);
    lines.push("\t\t\tcopy_headers Remote-User Remote-Email");
    lines.push("\t\t}");
    lines.push(`\t\treverse_proxy ${upstreamOf(route)}`);
    lines.push("\t}");
  } else {
    lines.push(`\treverse_proxy ${upstreamOf(route)}`);
  }

  lines.push(...unavailableLines(route.customDirectives));
  lines.push(...routePolicyLines(route.routePolicy));
  lines.push(...customDirectiveLines(route.customDirectives));

  lines.push("}");
  return lines.join("\n");
}

/** One HTTP site block per http route, each preceded by a blank separator. */
function buildHttpSiteBlocks(
  httpRoutes: ProxyRouteInput[],
  options: {
    authzUpstream?: string;
    edgeLogSink?: string;
    crowdsec?: CrowdsecConfig;
  },
): string[] {
  const lines: string[] = [];
  for (const route of httpRoutes) {
    lines.push("");
    lines.push(
      buildHttpBlock(route, {
        authzUpstream: options.authzUpstream,
        edgeLogSink: options.edgeLogSink,
        crowdsec: Boolean(options.crowdsec),
      }),
    );
  }
  return lines;
}

export function buildCaddyfile(
  routes: ProxyRouteInput[],
  adminBind: string,
  options: {
    acmeEmail?: string | null;
    authzUpstream?: string;
    edgeLogSink?: string;
    crowdsec?: CrowdsecConfig;
    /** false ⇒ emit `auto_https disable_redirects` (operator runs HTTP→HTTPS
     *  elsewhere). Undefined/true keeps Caddy's default auto-redirect. */
    httpsAutoRedirect?: boolean | null;
    /** CIDRs of the hops in front of Caddy, so it attributes requests to the
     *  visitor rather than to the CDN. See ./trusted-proxies. */
    trustedProxies?: string | null;
  } = {},
): string {
  for (const route of routes) assertSafeRoute(route);
  const httpRoutes = routes.filter((r) => r.type === "http");
  const layer4Routes = routes.filter((r) => r.type === "layer4");
  // A custom-cert route never triggers ACME (Caddy serves the uploaded pair),
  // so it does not force the global registration email on its own.
  const anyUsesAcme = routes.some((r) => r.usesAcme && !r.customCert);

  const lines = buildGlobalBlock({
    adminLine: `admin ${adminBind}`,
    acmeEmail: options.acmeEmail,
    anyUsesAcme,
    httpsAutoRedirect: options.httpsAutoRedirect,
    crowdsec: options.crowdsec,
    edgeLogSink: options.edgeLogSink,
    trustedProxies: options.trustedProxies,
    layer4Routes,
  });
  lines.push(...buildHttpSiteBlocks(httpRoutes, options));
  lines.push(...buildLayer4SiteBlocks(layer4Routes));

  return lines.join("\n") + "\n";
}

export function buildProjectFragment(
  routes: ProxyRouteInput[],
  options: {
    acmeEmail?: string | null;
    authzUpstream?: string;
    edgeLogSink?: string;
    crowdsec?: CrowdsecConfig;
    trustedProxies?: string | null;
  } = {},
): string {
  for (const route of routes) assertSafeRoute(route);
  const httpRoutes = routes.filter((r) => r.type === "http");
  const layer4Routes = routes.filter((r) => r.type === "layer4");

  if (httpRoutes.length === 0 && layer4Routes.length === 0) {
    return "";
  }

  // A custom-cert route never triggers ACME (Caddy serves the uploaded pair),
  // so it does not force the global registration email on its own.
  const anyUsesAcme = routes.some((r) => r.usesAcme && !r.customCert);
  const lines = buildGlobalBlock({
    adminLine: "admin off",
    acmeEmail: options.acmeEmail,
    anyUsesAcme,
    crowdsec: options.crowdsec,
    edgeLogSink: options.edgeLogSink,
    trustedProxies: options.trustedProxies,
    layer4Routes,
  });
  lines.push(...buildHttpSiteBlocks(httpRoutes, options));
  lines.push(...buildLayer4SiteBlocks(layer4Routes));

  return lines.join("\n") + "\n";
}
