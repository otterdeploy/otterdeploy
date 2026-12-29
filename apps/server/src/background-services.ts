/**
 * In-process background services: the interval schedulers/sweepers the
 * control plane runs alongside the HTTP server. Split out of index.ts (which
 * has a hard line cap) as the list grew; each entry logs its own readiness so
 * startup output is unchanged. Returns a single stop handle for shutdown.
 */
import { startBackupScheduler } from "@otterdeploy/api/backups";
import { desiredEdgeRevision, startEdgeWatch } from "@otterdeploy/api/caddy";
import { claimEdgeOwnership, requestEdgeSync } from "@otterdeploy/api/caddy/edge-sync";
import { startCheckRunner } from "@otterdeploy/api/check-runner";
import { startEphemeralDbSweeper } from "@otterdeploy/api/ephemeral-db";
import { startPreviewReaper } from "@otterdeploy/api/git/preview-reaper";
import { startDataFolderSweep } from "@otterdeploy/api/lib/data-folder-sweep";
import { startPrivateWorker } from "@otterdeploy/api/mesh/private-worker";
import { startMetricsSampler } from "@otterdeploy/api/metrics";
import { startAuditAnomalyScan } from "@otterdeploy/api/notifications/audit-anomaly";
import { startEdgeThreatScan } from "@otterdeploy/api/notifications/edge-anomaly";
import { startFirewallRecorder } from "@otterdeploy/api/routers/firewall/recorder";
import { startBlocklistScheduler } from "@otterdeploy/api/routers/firewall/scheduler";
import { startDeployCrashWatcher } from "@otterdeploy/api/routers/project/deploy-crash-watcher";
import { startNodeEnrollmentReaper } from "@otterdeploy/api/routers/server/enrollment";
import { startProvisionReaper } from "@otterdeploy/api/routers/server/provision-status";
import { startCertRecheckSweep } from "@otterdeploy/api/routers/service/cert-recheck-sweep";
import { startCertStateProbe } from "@otterdeploy/api/routers/service/cert-state-probe";
import {
  startHealthAgentReconciler,
  startHostHealthMonitor,
  startLocalHealthSampler,
  startOrphanResourceGc,
  startServiceDownWatch,
} from "@otterdeploy/api/system-health";
import { reconcileInterruptedDeployments } from "@otterdeploy/jobs/reconcile";
import { Result } from "better-result";
import { log } from "evlog";

/** Periodic deploy reconcile. The builder runs the same pass at ITS boot, but
 *  if the builder dies (or never comes up) nobody would ever fail its orphaned
 *  pending/building rows. Every 5m; the min-age grace lives in the reconcile
 *  itself (DEFAULT_MIN_ROW_AGE_MS) so no caller can sweep a live inline stack
 *  deploy: a 3m override here still shot deploys whose image pull ran longer.
 *  The Redis run-once lock inside makes concurrent passes (builder + this)
 *  safe. */
function startDeployReconcile(): () => void {
  const RECONCILE_INTERVAL_MS = 5 * 60_000;
  const tick = () => {
    void reconcileInterruptedDeployments().catch((cause) => {
      log.warn({
        reconcile: { event: "periodic-failed" },
        error: cause instanceof Error ? cause.message : String(cause),
      });
    });
  };
  const interval = setInterval(tick, RECONCILE_INTERVAL_MS);
  return () => clearInterval(interval);
}

export function startBackgroundServices(): () => void {
  const stops: Array<() => void> = [];
  const start = (step: string, fn: () => () => void) => {
    stops.push(fn());
    log.info({ startup: { step, status: "ready" } });
  };

  // Reconcile persistent private services on the control plane.
  start("netbird-services", startPrivateWorker);

  // Backup schedule scanner: scans backup_schedule rows every minute and
  // runs due backups + retention (docs/designs/backups.md). DB is the source
  // of truth so cron/retention edits take effect immediately.
  start("backup-scheduler", startBackupScheduler);

  // Metrics sampler: records CPU/memory/network for managed containers into
  // resource_metric every 30s (feeds the service-node metrics charts).
  start("metrics-sampler", startMetricsSampler);

  // Host-health monitor: samples server memory/disk/docker usage every 5m,
  // records the platform_metric series, and emits host.pressure notifications
  // when thresholds are crossed.
  start("host-health-monitor", startHostHealthMonitor);

  // Per-server health (docs/designs/server-health-agent.md): the local 60s
  // sampler upserts this machine's snapshot into server_health_sample (feeds
  // the Servers page rows); the reconciler (swarm runtime only) keeps the
  // global health-agent service deployed so every node reports the same way.
  start("local-health-sampler", startLocalHealthSampler);
  start("health-agent-reconciler", startHealthAgentReconciler);

  // Ephemeral DB credential sweeper: disposes expired short-lived database
  // roles (terminate sessions + DROP ROLE) every minute. Postgres's own
  // VALID UNTIL already blocks new logins at expiry; this is the cleanup.
  start("ephemeral-db-sweeper", startEphemeralDbSweeper);

  // Node-enrollment safety net: retries durable Swarm token rotations after
  // daemon outages/restarts and rotates any redeemed enrollment that expires
  // before its joining node can report completion.
  start("node-enrollment-reaper", startNodeEnrollmentReaper);

  // Stalled-provision reaper: `server.provision` runs once, so a worker that
  // dies mid-job would leave its server in provisioning/joining forever (and
  // retry only accepts `failed`). Fails rows with no progress past the stall
  // window so the operator can retry them.
  start("provision-reaper", startProvisionReaper);

  // Managed blocklists: re-import enabled public/custom lists into CrowdSec on
  // their interval so the imported decisions refresh before they expire.
  start("blocklist-scheduler", startBlocklistScheduler);

  // Certificate re-probe: a route created before its DNS record propagated was
  // written with `usesAcme: false` and nothing ever re-evaluated it, so it
  // served a self-signed cert until an operator noticed and pressed Recheck.
  // Upgrade-only; the downgrade guard owns the other direction.
  start("cert-recheck-sweep", startCertRecheckSweep);

  // Certificate state probe: settles each ACME route's cert_state from the
  // certificate the edge actually serves, so a route whose issuance event was
  // never seen (cert obtained before an upgrade, sink down) still shows its
  // valid cert instead of "unknown" until the next renewal.
  start("cert-state-probe", startCertStateProbe);

  // Edge config watch: when the control-plane Caddy stops running the config
  // last loaded into it (it restarted from the stub Caddyfile, or its config
  // was replaced), reconcile so routes come back without a server restart.
  // Also when the database holds routes this process never loaded: the build
  // worker writes a git stack's routes but cannot reach the edge.
  // Its reconciles ride the same queue as the route writers', so the two
  // never load Caddy at once, and a reload it retries records its failure on
  // the routes it carried.
  claimEdgeOwnership();
  start("edge-watch", () =>
    startEdgeWatch(
      // A reconcile that threw counts as a failed load: the watch backs off.
      () =>
        requestEdgeSync().then((outcome) =>
          outcome.isOk() ? outcome.value : { loadError: outcome.error.message },
        ),
      () =>
        Result.tryPromise({
          try: desiredEdgeRevision,
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
    ),
  );

  // Firewall decision recorder: CrowdSec deletes a decision the moment its TTL
  // elapses, so without this an expired ban leaves no trace anywhere in the
  // product. Each pass diffs the live LAPI set against our open rows and
  // stamps the ones that have gone. Read-only against CrowdSec; enforcement is
  // entirely the bouncers'.
  start("firewall-recorder", startFirewallRecorder);

  // Data-folder orphan sweep: reclaims artifact dirs (resources/projects/
  // backups) whose owning DB row is gone, e.g. after a crashed teardown
  // (docs/designs/data-folder.md, Phase 5). No-op when /data isn't in use.
  start("data-folder-sweep", startDataFolderSweep);

  // Orphaned-resource GC: the Docker-object analogue of the data-folder sweep.
  // Retries teardown for runtime objects (swarm services/containers/volumes/
  // networks/images) whose delete couldn't reach the daemon, recorded in
  // orphaned_resource. Every 5m; idempotent, backs off per-row.
  start("orphan-resource-gc", startOrphanResourceGc);

  // PR-preview idle GC: hourly, tears down active non-paused previews past
  // their autoTeardownAt (keep-alive pins = NULL deadline, never reaped).
  start("preview-reaper", startPreviewReaper);

  // Audit-anomaly scan: periodic, conservative rules over recent audit rows
  // (denial bursts, mass deletions) that emit `audit.anomaly` notifications.
  start("audit-anomaly-scan", startAuditAnomalyScan);

  // Deploy reconcile. Fails orphaned pending/building deployment rows whose
  // queue job is gone (builder crash, queue outage) so nothing sits in limbo
  // waiting for the next builder restart.
  start("deploy-reconcile", startDeployReconcile);

  // Deploy crash watcher. Container die/oom events become deployment-log
  // lines ("restarting, attempt 2 of 5" / "gave up after 5 attempts"),
  // instant resource-changed pushes, and deploy.crashed notifications.
  start("deploy-crash-watcher", startDeployCrashWatcher);

  // Service down watch. The crash watcher above only hears about deaths it is
  // AWAKE for, and the health detector only speaks about containers that
  // exist. This is the periodic desired-vs-actual pass that catches what both
  // miss: a resource whose deployment says `running` with nothing running.
  start("service-down-watch", startServiceDownWatch);

  // Health checks (Monitoring): runs each organization's checks on schedule and
  // keeps the history their uptime is read from.
  start("check-runner", startCheckRunner);

  // Edge-threat scan: flags client IPs hammering an org's domains with
  // scanner-style probes (/.env, /actuator, *.php, ?cmd=…) and emits
  // `edge.probe` so subscribed channels can alert.
  start("edge-threat-scan", startEdgeThreatScan);

  return () => {
    for (const stop of stops) stop();
  };
}
