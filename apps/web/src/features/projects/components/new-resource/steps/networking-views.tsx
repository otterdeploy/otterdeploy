/**
 * Per-kind views for the Networking step (static build, and the default
 * ports + health + edge summary). Split out of networking.tsx so that file
 * + its dispatcher stay under the line caps.
 *
 * Honesty notes:
 *   - The old CronSchedule / WorkerNetworking views were removed: cron is
 *     `comingSoon`-gated (no scheduler exists) and portless worker kinds
 *     drop the Networking step entirely, so both were unreachable
 *     decoration whose inputs went nowhere.
 *   - The health-check fields are REAL: they map to the same portable
 *     wget||curl `CMD-SHELL` probe the service settings card writes
 *     (healthcheck-http.ts) and land in the manifest's `healthcheck`,
 *     which the swarm driver enforces. The old "successes before ready"
 *     input was removed. Docker has no such concept.
 *   - The edge-proxy section is a plain summary of platform defaults.
 *     They are not per-service toggles anywhere in the reconciler, so
 *     rendering switches for them would be fake controls.
 */

import type { ProjectId } from "@otterdeploy/shared/id";

import { useSelector } from "@tanstack/react-form";
import { useTranslation } from "react-i18next";

import { Card, CardContent } from "@/shared/components/ui/card";

import { portDefaultHint } from "../build-defaults";
import { useFormContext } from "../form-context";
import { SectionHeader } from "../form-primitives";
import { frameworkLabel } from "../frameworks";
import { usePublicHostPreview } from "../use-public-host-preview";
import { useRepoDetection } from "../use-repo-detection";
import { selfSignedGeneratedHost, tlsEdgeRow } from "./edge-tls";

export function StaticBuild() {
  const form = useFormContext();
  const { framework } = useRepoDetection();
  const label = frameworkLabel(framework);
  return (
    <>
      <SectionHeader
        title="Static build"
        sub="Railpack builds this into a Caddy image and serves it over our Caddy edge, with no port and no Dockerfile. Platform defaults (TLS, HTTP → HTTPS, HTTP/3, compression) apply automatically. Requires a project container registry for the build."
      />
      <Card className="mt-3 rounded-md">
        <CardContent>
          <form.AppField name="spa">
            {(f) => (
              <f.SwitchField
                label="Single-page app (SPA) routing"
                description={
                  label
                    ? `Detected ${label}, set automatically. Fall back to index.html for unmatched routes.`
                    : "Fall back to index.html for unmatched routes · Vite / React / Vue / Angular"
                }
              />
            )}
          </form.AppField>
        </CardContent>
      </Card>
    </>
  );
}

// What the Caddy edge applies to every public route. Stated, not toggled:
// none of these are per-service settings in the reconciler today. The TLS row
// is not in this list because it is not the same for every route: see
// ./edge-tls (a generated sslip.io host is served self-signed).
const EDGE_DEFAULTS: Array<{ label: string; sub: string }> = [
  { label: "HTTP → HTTPS", sub: "Plain-HTTP requests are redirected" },
  { label: "HTTP/3 + compression", sub: "QUIC and zstd/gzip encoding where clients support them" },
  { label: "WebSockets + real IP", sub: "ws:// upgrades pass through; X-Forwarded-For is set" },
];

export function PortsAndHealth({ projectId }: { projectId: ProjectId }) {
  const { t } = useTranslation();
  const form = useFormContext();
  const detection = useRepoDetection();
  const builderId = useSelector(form.store, (s) => s.values.builderId);
  // Where the prefilled port came from: the Dockerfile's EXPOSE when the
  // Dockerfile builds it, else the framework's conventional port.
  const portHint = portDefaultHint(builderId, detection);

  // The hostname a public row with no typed host will actually publish at.
  // Resolved by the server (org base domain → local dev base → sslip), shown
  // as the host input's placeholder and echoed below so "Public, no
  // hostname" is never a silent unknown.
  const name = useSelector(form.store, (s) => s.values.name);
  const ports = useSelector(form.store, (s) => s.values.ports);
  const preview = usePublicHostPreview(projectId, name);
  const derivedHost = preview?.fqdn ?? null;
  const edgeRows = [tlsEdgeRow(selfSignedGeneratedHost(ports, preview), t), ...EDGE_DEFAULTS];
  const publicWithoutHost = ports.some((p) => p.public && p.host.trim() === "");
  const publicWithCustomHost = ports.some((p) => p.public && p.host.trim() !== "");

  return (
    <>
      <SectionHeader title="Ports" sub={portHint ?? "Which container ports should be exposed?"} />
      <form.AppField name="ports">
        {(f) => <f.PortsField hostPlaceholder={derivedHost ?? undefined} />}
      </form.AppField>
      {publicWithoutHost && derivedHost && (
        <p className="mt-2 text-[11px] text-muted-foreground">
          Public with no hostname publishes at{" "}
          <span className="font-mono text-foreground/80">{derivedHost}</span>. Type a hostname to
          override.
        </p>
      )}
      {/* A typed hostname is NOT live on create. It has to prove itself by DNS
          first (routers/service/domain-rules.ts: the route is created
          `enabled: false` until `provenByDns`), and until then the Review step
          printing "public route: https://…" reads as a promise the deploy does
          not keep — which is exactly how the reporter read it (od-ozar).
          The generated-host case above needs no such warning: it already shows
          the real address, sslip fallback included. */}
      {publicWithCustomHost && (
        <p className="mt-2 text-[11px] text-muted-foreground">
          A custom hostname is not served until its DNS points at this install and verifies. The
          service deploys either way; the route turns on once the record resolves.
        </p>
      )}

      <div className="mt-4.5">
        <SectionHeader
          title="Health check"
          sub="Optional HTTP probe against the primary port, run inside the container as a wget/curl one-liner. Images with neither (nor sh) will fail the check. Leave the path empty to rely on process liveness."
        />
      </div>
      <Card className="mt-2.5 rounded-md">
        <CardContent className="flex flex-col gap-2.5">
          <div className="grid grid-cols-[2fr_1fr_1fr_1fr] gap-2.5">
            <form.AppField name="healthPath">
              {(f) => (
                <f.TextField
                  label="Path (empty = off)"
                  className="font-mono"
                  placeholder="/healthz"
                />
              )}
            </form.AppField>
            <form.AppField name="healthInterval">
              {(f) => <f.NumberField label="Interval (s)" min={1} className="font-mono" />}
            </form.AppField>
            <form.AppField name="healthTimeout">
              {(f) => <f.NumberField label="Timeout (s)" min={1} className="font-mono" />}
            </form.AppField>
            <form.AppField name="healthRetries">
              {(f) => <f.NumberField label="Retries" min={1} className="font-mono" />}
            </form.AppField>
          </div>
        </CardContent>
      </Card>

      <div className="mt-4.5">
        <SectionHeader
          title="Edge proxy"
          sub="Applied by the platform to every public route. Not configurable per service yet."
        />
      </div>
      <Card className="mt-2.5 gap-0 rounded-md p-4">
        {edgeRows.map((d, i) => (
          <div
            key={d.label}
            className={`flex items-start gap-3 py-2 text-xs ${
              i === edgeRows.length - 1 ? "" : "border-b border-border/60"
            }`}
          >
            <span className="w-36 shrink-0 pt-px text-[11px] text-muted-foreground">{d.label}</span>
            <span className="flex-1 leading-relaxed text-foreground/90">{d.sub}</span>
          </div>
        ))}
      </Card>
    </>
  );
}
