/**
 * Response/entity shapes for `service.*`.
 *
 * Split out of contract.ts, which had grown past the 250-line cap with three
 * distinct concerns in one file: what a service LOOKS like (here), what
 * callers may SEND (./contract-inputs.ts), and the procedure list itself.
 * Splitting on those seams keeps each readable on its own and makes the
 * dependency one-way: schemas know nothing about inputs or procedures.
 */

import type { ContainerOptions } from "@otterdeploy/shared/container-options";

import * as z from "zod";

import { projectIdField, resourceIdField } from "../project/contract/shared";

// ---------------------------------------------------------------------------
// Shared schemas
// ---------------------------------------------------------------------------

const servicePortSchema = z.object({
  id: z.string(),
  containerPort: z.number().int().positive(),
  protocol: z.enum(["tcp", "udp"]),
  appProtocol: z.enum(["http", "tcp"]),
  isPrimary: z.boolean(),
});

export const servicePortInputSchema = z.object({
  // A TCP/UDP port: one past 65535 created a service no runtime can publish,
  // and the call then waited on its first deploy.
  containerPort: z.number().int().min(1).max(65_535),
  protocol: z.enum(["tcp", "udp"]).optional(),
  appProtocol: z.enum(["http", "tcp"]).optional(),
  isPrimary: z.boolean().optional(),
});

const serviceRestartSchema = z.object({
  condition: z.enum(["none", "on-failure", "any"]),
  maxAttempts: z.number().int().nonnegative().nullable(),
  delayMs: z.number().int().nonnegative(),
});

const serviceHealthcheckSchema = z
  .object({
    cmd: z.array(z.string()).nullable(),
    intervalMs: z.number().int().positive().nullable(),
    timeoutMs: z.number().int().positive().nullable(),
    retries: z.number().int().nonnegative().nullable(),
    startMs: z.number().int().nonnegative().nullable(),
  })
  .nullable();

const serviceResourcesSchema = z.object({
  cpuLimit: z.number().nonnegative().nullable(),
  memoryLimitMb: z.number().int().positive().nullable(),
  cpuReservation: z.number().nonnegative().nullable(),
  memoryReservationMb: z.number().int().positive().nullable(),
});

const serviceRuntimeSchema = z.object({
  serviceId: z.string().nullable(),
  serviceName: z.string(),
  networkName: z.string(),
  /** `unknown`: the live state could not be read (Docker did not answer), so
   *  the row shows its saved configuration and `errorMessage` says why. A list
   *  never fails whole because the daemon is down. */
  status: z.enum(["running", "starting", "stopped", "missing", "error", "unknown"]),
  health: z.enum(["healthy", "unhealthy", "starting"]).nullable(),
  /** Why the runtime is failing, in the runtime's own words (a task's error:
   *  an image that will not pull, a full disk, a container that will not
   *  start). Null when nothing is failing, or the runtime gives no reason.
   *  Without it, `error` left the operator nothing to act on. */
  errorMessage: z.string().nullable(),
});

export const containerOptionsSchema = z.object({
  hostname: z.string().optional(),
  hostnameNotApplied: z.string().optional(),
  workingDir: z.string().optional(),
  init: z.boolean().optional(),
  shmSizeBytes: z.number().optional(),
  tmpfs: z
    .array(
      z.object({
        target: z.string(),
        sizeBytes: z.number().optional(),
        mode: z.number().optional(),
      }),
    )
    .optional(),
  ulimits: z.array(z.object({ name: z.string(), soft: z.number(), hard: z.number() })).optional(),
  extraHosts: z.array(z.object({ host: z.string(), address: z.string() })).optional(),
  capAdd: z.array(z.string()).optional(),
  capDrop: z.array(z.string()).optional(),
  sysctls: z.record(z.string(), z.string()).optional(),
}) satisfies z.ZodType<ContainerOptions>;

export const serviceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  status: z.enum(["draft", "valid", "invalid"]),

  image: z.string(),
  imageDigest: z.string().nullable(),
  command: z.array(z.string()).nullable(),
  entrypoint: z.array(z.string()).nullable(),
  /** Who the container runs as; null = the image's own user. */
  user: z.string().nullable(),
  /** What a compose file sets on the container beyond that; null = nothing. */
  containerOptions: containerOptionsSchema.nullable(),
  replicas: z.number().int().nonnegative(),
  // Non-null = paused (scaled to zero via service.pause); holds the replica
  // count service.resume restores. Null = not paused.
  pausedReplicas: z.number().int().positive().nullable(),
  placementServerId: z.string().nullable(),
  /** Dedicated build server for THIS service; null inherits the project's,
   *  then the shared default. Distinct from placementServerId, which is where
   *  the container runs. */
  buildServerId: z.string().nullable(),

  restart: serviceRestartSchema,
  healthcheck: serviceHealthcheckSchema,
  resources: serviceResourcesSchema,
  ports: z.array(servicePortSchema),

  publicEnabled: z.boolean(),
  publicDomain: z.string().nullable(),
  internalHostname: z.string(),
  /** Extra docker networks (names) joined in addition to the project
   *  network. The project network itself is `runtime.networkName`. */
  extraNetworks: z.array(z.string()),

  runtime: serviceRuntimeSchema,

  /** What deploys a git-built service: `push` when its repo is bound through
   *  a connected installation (the provider webhook fires on commits),
   *  `manual` when it is bound by public URL (no webhook, so only a Deploy
   *  click builds it). Null for a pulled image or an upload. */
  deployTrigger: z.enum(["push", "manual"]).nullable(),

  /** Is the saved env the env the container runs? See views.ts envLiveness. */
  env: z.object({
    state: z.enum(["live", "pending", "unknown"]),
    changedAt: z.string().nullable(),
    appliedAt: z.string().nullable(),
  }),

  createdAt: z.string(),
  updatedAt: z.string(),
});

/** What `service.create` / `update` / `restart` answer: the service, plus the
 *  deployment its rollout runs under. The rollout continues in the background;
 *  follow this row for its outcome (`running`, or `failed` with the reason).
 *  Null when the change started no rollout of its own. */
export const serviceMutationSchema = serviceSchema.extend({
  deploymentId: z.string().nullable(),
});

export const envVarSchema = z.object({
  id: z.string(),
  serviceResourceId: z.string(),
  key: z.string(),
  /** Empty string when `sealed`: mapEnvVar masks unconditionally. */
  value: z.string(),
  /** Write-only: the row can be replaced or deleted, never read back. The
   *  editor renders these as replace-only with reveal disabled. Computed by
   *  `mapEnvVar` all along; this schema was quietly dropping it. */
  sealed: z.boolean(),
});

/** One row of `service.env.effective`. See routers/service/env-effective.ts
 *  for why `value` is masked for secret and sealed rows. */
export const effectiveEnvRowSchema = z.object({
  key: z.string(),
  value: z.string(),
  declared: z.string().nullable(),
  isSecret: z.boolean(),
  sealed: z.boolean(),
  unresolved: z.boolean(),
});

// One published host for a service. `id` is the underlying proxy_route id.
// The same id the deployment-protection / guest surfaces address.
export const serviceDomainSchema = z.object({
  id: z.string(),
  // Scoping ids, carried on every row so the web client's on-demand
  // `serviceDomainsCollection` can filter subsets by (project, resource) via
  // `where` (loadSubset): same reason `deploymentTaskSchema` extends its base.
  projectId: projectIdField,
  resourceId: resourceIdField,
  domain: z.string(),
  /** Container port this host proxies to. Each host picks its own, so one
   *  service can publish an API on :8000 and a dashboard on :3000. */
  port: z.number().int(),
  source: z.enum(["generated", "custom"]),
  isPrimary: z.boolean(),
  // "disabled" is the system gate (unexposed / verification pending);
  // "paused" is the operator's explicit off switch: config intact, out of Caddy.
  status: z.enum(["live", "disabled", "paused"]),
  // Reachability of the host (add-and-go): does DNS point here yet, and how.
  dnsState: z.enum(["pointed", "proxied", "unpointed", "unknown"]),
  dnsCheckedAt: z.string().nullable(),
  // TLS cert lifecycle, promoted from Caddy's ACME log events.
  certState: z.enum(["unknown", "obtaining", "valid", "failed"]),
  certError: z.string().nullable(),
  certCheckedAt: z.string().nullable(),
  // Whether the edge runs this host's latest change. Writes
  // answer before the Caddy reload: "pending" until it lands, "failed" (with
  // `edgeError`) when Caddy refused it. Pushed live on the project stream.
  edgeState: z.enum(["synced", "pending", "failed"]),
  edgeError: z.string().nullable(),
  usesAcme: z.boolean(),
  // False for names no public CA will sign (generated sslip.io / .localhost
  // hosts): their self-signed certificate is permanent, not a DNS problem.
  publicCertEligible: z.boolean(),
  // Which certificate the edge serves: Let's Encrypt, an uploaded chain, or
  // Caddy's self-signed one. An uploaded chain leaves usesAcme false.
  certSource: z.enum(["acme", "internal", "custom"]),
  protected: z.boolean(),
  ownershipVerified: z.boolean(),
  verifyRecord: z.string().nullable(),
  verifyToken: z.string().nullable(),
  // The IP to point an A record at (our server). Null when unknown (dev).
  dnsTarget: z.string().nullable(),
});
