/**
 * Health-agent lifecycle (docs/designs/server-health-agent.md):
 *
 *  - startLocalHealthSampler: every 60s, sample THIS machine with
 *    getHostHealth() and upsert into server_health_sample for the bootstrap
 *    localhost row(s). Runs under every runtime; on the single-host default
 *    this alone makes per-server health complete. Each pass first makes sure
 *    every org HAS its localhost row: the row used to be born only when
 *    someone listed servers, so an install nobody had opened yet (or one set
 *    up over the API) had no row to sample and reported nothing for hours.
 *
 *  - startHealthAgentReconciler: wherever this daemon is a swarm manager,
 *    ensure the `otterdeploy-health-agent` GLOBAL service exists (one task
 *    per node, including late joiners). Keyed on the swarm, NOT on
 *    DEPLOY_RUNTIME: joining a worker makes it a swarm node under either
 *    runtime, and the agent is platform infrastructure, so a worker on the
 *    plain-Docker runtime reports the same way. A single-host install with
 *    no swarm has no other node to watch and is left alone (no swarm init).
 *    The spec is hand-built, not routed through
 *    buildServiceSpec: the agent is platform infrastructure, not an app
 *    service, and it needs Mode.Global which the app builder doesn't emit.
 *    The agent runs the server's own image (platform-image.ts), so drift
 *    (image or ingest URL changed, e.g. after a platform update or a
 *    different build) recreates the service, which also re-mints the token.
 *
 * The MANAGER node runs both the local sampler AND an agent task; both write
 * the same row via the same upsert, so the duplication is harmless (last
 * writer wins with identical data).
 */
import { db } from "@otterdeploy/db";
import { PLATFORM_SETTINGS_ID, platformSettings } from "@otterdeploy/db/schema/platform";
import { server } from "@otterdeploy/db/schema/server";
import { Docker, type ServiceCreateOptions } from "@otterdeploy/docker";
import { env } from "@otterdeploy/env/server";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import { log } from "evlog";
import { cpus, totalmem } from "node:os";

import { bootstrapLocalhostForEveryOrg } from "../routers/server/bootstrap-localhost";
import { HEALTH_SAMPLE_INTERVAL_MS, recordHealthSample } from "./agent-ingest";
import { mintAgentToken } from "./agent-token";
import { getHostHealth } from "./host-health";
import { hostHostname } from "./host-identity";
import { agentImageFor, configuredServerImage, resolveServerImage } from "./platform-image";

const AGENT_SERVICE_NAME = "otterdeploy-health-agent";
const RECONCILE_INTERVAL_MS = 10 * 60 * 1000;

// ─── local sampler ──────────────────────────────────────────────────────────

/** One sampler pass. Exported for tests: the timer only repeats it. */
export async function sampleLocalHost(): Promise<void> {
  // Born here, not on first list: the control plane reports from boot.
  await bootstrapLocalhostForEveryOrg();
  // The bootstrap convention: every org gets a `localhost` row for the
  // machine the control plane runs on. Match by host, not hostname: the
  // hostname column is descriptive (and was a container id until the host's
  // own /etc/hostname was mounted in); `host` is the stable key.
  const rows = await db
    .select({
      id: server.id,
      organizationId: server.organizationId,
      cpuTotal: server.cpuTotal,
      memTotalGb: server.memTotalGb,
      daemonVersion: server.daemonVersion,
    })
    .from(server)
    .where(eq(server.host, "127.0.0.1"));
  if (rows.length === 0) return;

  const health = await getHostHealth();
  const hostname = hostHostname();
  await recordHealthSample(rows, {
    hostname,
    health,
    capacity: { cpuTotal: cpus().length, memTotalGb: totalmem() / 1024 ** 3 },
  });
  // Rows bootstrapped inside the container carry its id as the hostname;
  // the first sample that knows the host's real name puts it right.
  await db
    .update(server)
    .set({ hostname })
    .where(
      and(eq(server.host, "127.0.0.1"), or(isNull(server.hostname), ne(server.hostname, hostname))),
    );
}

export function startLocalHealthSampler(): () => void {
  const run = () =>
    void sampleLocalHost().catch((cause) =>
      log.warn({
        healthSampler: { error: cause instanceof Error ? cause.message : String(cause) },
      }),
    );
  run();
  const timer = setInterval(run, HEALTH_SAMPLE_INTERVAL_MS);
  return () => clearInterval(timer);
}

// ─── swarm agent reconciler ─────────────────────────────────────────────────

/** Where agents POST. Prefers the explicit override (odd topologies, private
 *  networks), else the platform serverIp, which multi-node installs need
 *  populated anyway for public URLs. */
async function resolveIngestUrl(): Promise<string | null> {
  // oxlint-disable-next-line node/no-process-env -- deploy-time escape hatch, not part of validated env
  const override = process.env.HEALTH_AGENT_INGEST_URL_OVERRIDE;
  if (override) return override;
  const [row] = await db
    .select({ serverIp: platformSettings.serverIp })
    .from(platformSettings)
    .where(eq(platformSettings.id, PLATFORM_SETTINGS_ID))
    .limit(1);
  const ip = env.SERVER_IP ?? row?.serverIp;
  if (!ip) return null;
  // oxlint-disable-next-line node/no-process-env -- compose-level var, deliberately outside validated env
  const port = process.env.CONTROL_PLANE_PORT ?? "3000";
  return `http://${ip}:${port}/api/agent/health`;
}

function buildAgentServiceSpec(
  image: string,
  ingestUrl: string,
  token: string,
): ServiceCreateOptions {
  return {
    Name: AGENT_SERVICE_NAME,
    Labels: {
      "otterdeploy.managed": "true",
      "otterdeploy.role": "health-agent",
      // Drift keys: reconcile compares these instead of diffing the spec.
      "otterdeploy.agent.image": image,
      "otterdeploy.agent.ingest": ingestUrl,
    },
    TaskTemplate: {
      ContainerSpec: {
        Image: image,
        // The unified image's run-from-source trick (builder does the same).
        Dir: "/app/apps/server",
        Command: ["bun", "run", "src/health-agent.ts"],
        Env: [
          `HEALTH_AGENT_INGEST_URL=${ingestUrl}`,
          `HEALTH_AGENT_TOKEN=${token}`,
          // Swarm env templating: each task learns which node it's on.
          "OTTERDEPLOY_NODE_HOSTNAME={{.Node.Hostname}}",
          `HEALTH_AGENT_INTERVAL_MS=${HEALTH_SAMPLE_INTERVAL_MS}`,
          // Read the HOST's procfs, not the container's. /proc/stat,
          // /proc/loadavg and /proc/diskstats already show host values inside
          // a container, but /proc/mounts and /proc/net/dev do NOT: without
          // this the agent would report the container's overlay root and its
          // own veth pair as the node's filesystems and interfaces.
          "HOST_PROC_PATH=/host/proc",
        ],
        Mounts: [
          { Type: "bind", Source: "/var/run/docker.sock", Target: "/var/run/docker.sock" },
          { Type: "bind", Source: "/proc", Target: "/host/proc", ReadOnly: true },
        ],
        Labels: { "otterdeploy.managed": "true", "otterdeploy.role": "health-agent" },
      },
      RestartPolicy: { Condition: "any", Delay: 5_000_000_000 },
      Resources: { Limits: { MemoryBytes: 256 * 1024 * 1024 } },
    },
    Mode: { Global: {} },
  };
}

/** A swarm manager can create the global service; anything else (no swarm,
 *  or a worker's daemon) has nothing to reconcile. */
async function isSwarmManager(docker: Docker): Promise<boolean> {
  const info = await docker.system.info();
  if (info.isErr()) throw info.error;
  const swarm = info.value.Swarm;
  return swarm?.LocalNodeState === "active" && swarm.ControlAvailable === true;
}

async function reconcileAgentService(): Promise<void> {
  const docker = Docker.fromEnv();
  try {
    // Checked first so a single-host install never warns about the server IP.
    if (!(await isSwarmManager(docker))) return;
    const ingestUrl = await resolveIngestUrl();
    if (!ingestUrl) {
      log.warn({
        healthAgent: {
          event: "reconcile-skipped",
          reason: "no server IP on record: set it on the Instance page",
        },
      });
      return;
    }
    // The server's own image, not the configured release: an install whose
    // compose file runs another build must not get agents of a different one.
    const image = agentImageFor(await resolveServerImage(docker), configuredServerImage());
    const listResult = await docker.services.list({ filters: { name: [AGENT_SERVICE_NAME] } });
    if (listResult.isErr()) throw listResult.error;
    const existing = listResult.value.find((s) => s.Spec?.Name === AGENT_SERVICE_NAME);

    if (existing) {
      const labels = existing.Spec?.Labels ?? {};
      const drifted =
        labels["otterdeploy.agent.image"] !== image ||
        labels["otterdeploy.agent.ingest"] !== ingestUrl;
      if (!drifted) return;
      if (existing.ID) {
        const removed = await docker.services.getService(existing.ID).remove();
        if (removed.isErr()) throw removed.error;
      }
      log.info({ healthAgent: { event: "recreate", image, ingestUrl } });
    } else {
      log.info({ healthAgent: { event: "create", image, ingestUrl } });
    }

    const token = await mintAgentToken();
    const created = await docker.services.create(buildAgentServiceSpec(image, ingestUrl, token));
    if (created.isErr()) throw created.error;
  } finally {
    docker.destroy();
  }
}

export function startHealthAgentReconciler(): () => void {
  const run = () =>
    void reconcileAgentService().catch((cause) =>
      log.warn({
        healthAgent: {
          event: "reconcile-failed",
          error: cause instanceof Error ? cause.message : String(cause),
        },
      }),
    );
  run();
  const timer = setInterval(run, RECONCILE_INTERVAL_MS);
  return () => clearInterval(timer);
}
