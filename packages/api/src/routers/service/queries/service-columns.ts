/**
 * The `createServiceRecord` input shape + its `serviceResource` column-group
 * mappers. Split out of service.ts so the insert transaction stays under the
 * complexity/line caps: each group folds the `?? default` choreography away
 * from the orchestration.
 */
import type { BuildConfig } from "@otterdeploy/shared/build-config";
import type { ContainerOptions } from "@otterdeploy/shared/container-options";
import type {
  EnvironmentId,
  GitRepoId,
  ProjectId,
  ResourceId,
  ServerId,
} from "@otterdeploy/shared/id";

export interface CreateServiceInput {
  projectId: ProjectId;
  /** Environment this service belongs to. Resources created before scoping
   *  carry NULL and are owned by the project's main environment. */
  environmentId?: EnvironmentId | null;
  name: string;
  status?: "draft" | "valid" | "invalid";
  /** Server this service is pinned to at birth, or null for "schedule
   *  anywhere". A create-time SEED only: `setServicePlacement` remains the one
   *  writable surface for changing it afterwards (see routers/service/
   *  placement.ts), exactly as `exposedSeeds` seeds exposure once and then
   *  leaves it to the child's Settings tab. */
  placementServerId?: ServerId | null;

  image: string;
  /** "image" = pull a pre-built tag; "git"/"upload" = built by apps/builder
   *  (git clone vs. an uploaded source tarball). */
  source?: "image" | "git" | "upload";
  /** When source = "git", path within the repo handed to nixpacks. */
  sourceSubdir?: string | null;
  /** Per-service git binding (git source only). Repo + branch this service
   *  builds from. Its own, not the project's. Resolved from the manifest's
   *  portable `owner/repo` upstream. Null when unbound. */
  gitRepoId?: GitRepoId | null;
  branch?: string | null;
  /** Fully-qualified image target (no tag); null = registry-less local build. */
  imageRepository?: string | null;
  /** Per-service PR-preview opt-in. Defaults off. */
  previewsEnabled?: boolean;
  command?: string[] | null;
  entrypoint?: string[] | null;
  /** Who the container runs as; null = the image's own user. */
  containerUser?: string | null;
  /** Limits, capabilities, /etc/hosts and the like; null = none asked for. */
  containerOptions?: ContainerOptions | null;
  replicas?: number;

  restartCondition?: "none" | "on-failure" | "any";
  restartMaxAttempts?: number | null;
  restartDelayMs?: number;
  restartWindowMs?: number | null;
  /** Grace between the stop signal and the kill; null = the runtime's default. */
  stopGracePeriodMs?: number | null;
  /** Stop signal override; null = the image's own. */
  stopSignal?: string | null;

  healthcheckCmd?: string[] | null;
  healthcheckIntervalMs?: number | null;
  healthcheckTimeoutMs?: number | null;
  healthcheckRetries?: number | null;
  healthcheckStartMs?: number | null;

  cpuLimit?: string | null;
  memoryLimitMb?: number | null;
  cpuReservation?: string | null;
  memoryReservationMb?: number | null;
  diskLimitMb?: number | null;
  swapLimitMb?: number | null;
  pidsLimit?: number | null;

  preDeploy?: string[] | null;
  postDeploy?: string[] | null;
  buildConfig?: BuildConfig | null;

  internalHostname: string;
  serviceName: string;
  networkName: string;
  /** Extra docker networks (names) joined in addition to the project
   *  network. Applied on the next deploy; unknown names are skipped there. */
  extraNetworks?: string[];

  /** Owning compose stack (the compose resource id). Null/omitted for a
   *  standalone service. Set when this service is materialized from a stack. */
  stackId?: ResourceId | null;

  /** The compose file's service KEY this child was materialized from. The
   *  addressing key for stack-scoped refs (`${{stack.db.HOST}}`); stable
   *  where resource names and hostnames are not. */
  composeService?: string | null;

  ports: Array<{
    containerPort: number;
    protocol?: "tcp" | "udp";
    appProtocol?: "http" | "tcp";
    isPrimary?: boolean;
  }>;

  /** `isSecret` is a display flag (values travel in plaintext either way),
   *  but an unset one means the UI shows a password in the clear. */
  env?: Array<{ key: string; value: string; isSecret?: boolean }>;
}

export function serviceCoreColumns(input: CreateServiceInput) {
  return {
    source: input.source ?? "image",
    sourceSubdir: input.sourceSubdir ?? null,
    gitRepoId: input.gitRepoId ?? null,
    branch: input.branch ?? null,
    imageRepository: input.imageRepository ?? null,
    previewsEnabled: input.previewsEnabled ?? false,
    command: input.command ?? null,
    entrypoint: input.entrypoint ?? null,
    containerUser: input.containerUser ?? null,
    containerOptions: input.containerOptions ?? null,
    replicas: input.replicas ?? 1,
    extraNetworks: input.extraNetworks ?? [],
  };
}

export function serviceRestartColumns(input: CreateServiceInput) {
  return {
    restartCondition: input.restartCondition ?? "on-failure",
    restartMaxAttempts: input.restartMaxAttempts ?? null,
    restartDelayMs: input.restartDelayMs ?? 5000,
    restartWindowMs: input.restartWindowMs ?? null,
    stopGracePeriodMs: input.stopGracePeriodMs ?? null,
    stopSignal: input.stopSignal ?? null,
  };
}

export function serviceHealthcheckColumns(input: CreateServiceInput) {
  return {
    healthcheckCmd: input.healthcheckCmd ?? null,
    healthcheckIntervalMs: input.healthcheckIntervalMs ?? null,
    healthcheckTimeoutMs: input.healthcheckTimeoutMs ?? null,
    healthcheckRetries: input.healthcheckRetries ?? null,
    healthcheckStartMs: input.healthcheckStartMs ?? null,
  };
}

export function serviceResourceColumns(input: CreateServiceInput) {
  return {
    cpuLimit: input.cpuLimit ?? null,
    memoryLimitMb: input.memoryLimitMb ?? null,
    cpuReservation: input.cpuReservation ?? null,
    memoryReservationMb: input.memoryReservationMb ?? null,
    diskLimitMb: input.diskLimitMb ?? null,
    swapLimitMb: input.swapLimitMb ?? null,
    pidsLimit: input.pidsLimit ?? null,
  };
}

export function serviceDeployColumns(input: CreateServiceInput) {
  return {
    preDeploy: input.preDeploy ?? null,
    postDeploy: input.postDeploy ?? null,
    buildConfig: input.buildConfig ?? null,
    stackId: input.stackId ?? null,
    composeService: input.composeService ?? null,
  };
}
