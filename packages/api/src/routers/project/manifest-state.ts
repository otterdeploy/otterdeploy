import type { ProjectId, ResourceId, ServerId } from "@otterdeploy/shared/id";
/**
 * Materialize the diff's `CurrentState` view from DB rows for a project.
 * Adapter only: pure diff logic lives in stack/manifest/diff.ts.
 */

import { db } from "@otterdeploy/db";
import { gitRepo } from "@otterdeploy/db/schema/git";
import {
  composeResource,
  databaseResource,
  resource,
  serviceEnvVar,
  servicePort,
  serviceResource,
} from "@otterdeploy/db/schema/project";
import { proxyRoute } from "@otterdeploy/db/schema/proxy-route";
import { server } from "@otterdeploy/db/schema/server";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type {
  CurrentCompose,
  CurrentDatabase,
  CurrentHealthcheck,
  CurrentService,
  CurrentServicePort,
  CurrentState,
} from "../../stack/manifest/diff";

import { publicScope } from "../../caddy/public-scope";
import { manifestRepoRef } from "../../git/gitlab-ids";
import { groupDomainsByService, loadPrivateState } from "./manifest-network-state";

interface ServiceStateRow {
  resource: typeof resource.$inferSelect;
  service: typeof serviceResource.$inferSelect;
  // The bound repo, left-joined via serviceResource.gitRepoId: what its
  // portable name, which the manifest diff compares against, is made from. Null
  // for image services or an unbound git service.
  boundRepo: Parameters<typeof manifestRepoRef>[0] | null;
}

// Map one joined service row + its resolved ports/env onto the diff's
// CurrentService view. Kept out of loadCurrentState so the field-by-field
// null-coalescing doesn't inflate that function's branch count.
/**
 * Fold the flat env rows into per-service maps: values, and their provenance.
 *
 * Its own function to keep `loadCurrentState` under the complexity cap, and
 * because the two maps have to be built in one pass over the same rows — a
 * value without its `source` is what let the diff delete an operator's secret.
 */
async function groupEnvByService(
  envs: ReadonlyArray<{
    serviceResourceId: string;
    key: string;
    value: string;
    sealed: boolean;
    source: string;
  }>,
): Promise<{
  envBySvc: Map<string, Record<string, string>>;
  envSourceBySvc: Map<string, Record<string, string>>;
}> {
  const envBySvc = new Map<string, Record<string, string>>();
  const envSourceBySvc = new Map<string, Record<string, string>>();
  for (const e of envs) {
    const existing = envBySvc.get(e.serviceResourceId) ?? {};
    const sources = envSourceBySvc.get(e.serviceResourceId) ?? {};
    sources[e.key] = e.source;
    envSourceBySvc.set(e.serviceResourceId, sources);
    // Encrypted at rest (od-3pp7): the manifest diff compares declared
    // plaintext against current state, so decrypt unsealed values here. Sealed
    // rows keep ciphertext (their plaintext never leaves the resolver),
    // exactly as this map carried before encryption.
    existing[e.key] = e.sealed ? e.value : await decryptEnvValue(e.value);
    envBySvc.set(e.serviceResourceId, existing);
  }
  return { envBySvc, envSourceBySvc };
}

function toCurrentService(
  row: ServiceStateRow,
  ports: CurrentServicePort[],
  env: Record<string, string>,
  envSource: Record<string, string>,
): CurrentService {
  return {
    name: row.resource.name,
    envSource,
    source: row.service.source,
    image: row.service.image || null,
    sourceSubdir: row.service.sourceSubdir,
    repo: row.boundRepo ? manifestRepoRef(row.boundRepo) : null,
    branch: row.service.branch ?? null,
    imageRepository: row.service.imageRepository ?? null,
    replicas: row.service.replicas,
    command: row.service.command ?? null,
    entrypoint: row.service.entrypoint ?? null,
    ports,
    env,
    publicEnabled: row.service.publicEnabled,
    previewsEnabled: row.service.previewsEnabled,
    preDeploy: row.service.preDeploy ?? null,
    postDeploy: row.service.postDeploy ?? null,
    buildConfig: row.service.buildConfig ?? null,
    ...runtimeLimits(row.service),
    healthcheck: currentHealthcheck(row.service),
  };
}

/** The stored healthcheck in the diff's shape, null when none is set. */
function currentHealthcheck(service: ServiceStateRow["service"]): CurrentHealthcheck | null {
  if (!service.healthcheckCmd) return null;
  return {
    cmd: service.healthcheckCmd,
    intervalMs: service.healthcheckIntervalMs ?? null,
    timeoutMs: service.healthcheckTimeoutMs ?? null,
    retries: service.healthcheckRetries ?? null,
    startMs: service.healthcheckStartMs ?? null,
  };
}

/** numeric(4,2) columns read back as strings. */
function storedCores(value: string | null): number | null {
  return value === null ? null : Number(value);
}

/** The restart policy and resource limits the manifest diff compares. */
function runtimeLimits(service: ServiceStateRow["service"]) {
  return {
    restartCondition: service.restartCondition,
    restartMaxAttempts: service.restartMaxAttempts,
    restartDelayMs: service.restartDelayMs,
    restartWindowMs: service.restartWindowMs,
    cpuLimit: storedCores(service.cpuLimit),
    memoryLimitMb: service.memoryLimitMb,
    cpuReservation: storedCores(service.cpuReservation),
    memoryReservationMb: service.memoryReservationMb,
    diskLimitMb: service.diskLimitMb,
    swapLimitMb: service.swapLimitMb,
    pidsLimit: service.pidsLimit,
  } satisfies Partial<CurrentService>;
}

/**
 * The deployed state a manifest is diffed against, within ONE environment.
 *
 * Scoping is a safety property, not a nicety: an apply resolved for staging
 * that diffed against production's rows would see production's resources as
 * "current" for the staging manifest, and plan updates (or deletes) against
 * them.
 *
 * The scope is REQUIRED rather than an optional environment id. This used to
 * take `environmentId?` and fall back to `IS NULL`, so a caller that forgot to
 * pass one still got a plausible-looking diff. Against the wrong rows. There
 * is no safe default here, so there isn't one.
 */
import type { EnvironmentScopeInput } from "./queries/resource";

import { decryptEnvValue } from "../../lib/env-crypto";
import { inEnvironmentScope } from "./queries/resource";

/**
 * What is deployed right now: the reconciler plans against it.
 */
export async function loadCurrentState(
  projectId: ProjectId,
  environmentScope: EnvironmentScopeInput,
): Promise<CurrentState> {
  const inScope = inEnvironmentScope(environmentScope);
  const [serviceRows, databaseRows, composeRows, bindings] = await Promise.all([
    db
      .select({
        resource,
        service: serviceResource,
        boundRepo: {
          fullName: gitRepo.fullName,
          cloneUrl: gitRepo.cloneUrl,
          providerRepoId: gitRepo.providerRepoId,
        },
      })
      .from(resource)
      .innerJoin(serviceResource, eq(serviceResource.resourceId, resource.id))
      // Resolve the bound repo's name for the diff's portable `repo` compare.
      // Left join. An image service or unbound git service has no gitRepoId.
      .leftJoin(gitRepo, eq(gitRepo.id, serviceResource.gitRepoId))
      // Compose member services are real service_resource rows owned by a
      // stack (stackId set). They reconcile through the stack, not the
      // top-level manifest, so exclude them here: otherwise every deployed
      // stack's children would read back as unmanaged "delete me" services.
      .where(
        and(
          eq(resource.projectId, projectId),
          isNull(serviceResource.stackId),
          isNull(resource.previewId),
          inScope,
        ),
      ),
    db
      .select({ resource, database: databaseResource })
      .from(resource)
      .innerJoin(databaseResource, eq(databaseResource.resourceId, resource.id))
      // Base rows only: a PR preview's branch DB reuses the base name and
      // would silently overwrite the base entry in the by-name map below.
      .where(and(eq(resource.projectId, projectId), isNull(resource.previewId), inScope)),
    db
      .select({ name: resource.name, id: resource.id })
      .from(resource)
      .innerJoin(composeResource, eq(composeResource.resourceId, resource.id))
      .where(and(eq(resource.projectId, projectId), isNull(resource.previewId), inScope)),
    loadPrivateState(projectId),
  ]);

  const services: Record<string, CurrentService> = {};
  if (serviceRows.length > 0) {
    const serviceIds = serviceRows.map((r) => r.service.resourceId);
    const [ports, envs, routes] = await Promise.all([
      db.select().from(servicePort).where(inArray(servicePort.serviceResourceId, serviceIds)),
      db
        .select()
        .from(serviceEnvVar)
        .where(
          and(
            inArray(serviceEnvVar.serviceResourceId, serviceIds),
            isNull(serviceEnvVar.previewId),
          ),
        ),
      db
        .select({ resourceId: proxyRoute.resourceId, domain: proxyRoute.domain })
        .from(proxyRoute)
        .where(and(inArray(proxyRoute.resourceId, serviceIds), publicScope())),
    ]);
    const domainsBySvc = groupDomainsByService(routes);

    const portsBySvc = new Map<string, CurrentServicePort[]>();
    for (const p of ports) {
      const list = portsBySvc.get(p.serviceResourceId) ?? [];
      list.push({
        containerPort: p.containerPort,
        protocol: p.protocol,
        appProtocol: p.appProtocol,
        isPrimary: p.isPrimary,
      });
      portsBySvc.set(p.serviceResourceId, list);
    }

    const { envBySvc, envSourceBySvc } = await groupEnvByService(envs);

    for (const row of serviceRows) {
      const svcPorts = portsBySvc.get(row.service.resourceId) ?? [];
      const svcEnv = envBySvc.get(row.service.resourceId) ?? {};
      const svcEnvSource = envSourceBySvc.get(row.service.resourceId) ?? {};
      services[row.resource.name] = {
        ...bindings.service(row.resource.id),
        ...toCurrentService(row, svcPorts, svcEnv, svcEnvSource),
        domains: domainsBySvc.get(row.service.resourceId) ?? [],
      };
    }
  }

  // A hosted database's manifest declares its server by NAME, so the current
  // state has to resolve ids back to names or every apply would restage the
  // same `host` change. The host may live in another project, so this is its
  // own lookup rather than a filter over `databaseRows`.
  const hostNames = await resolveHostNames(
    databaseRows.flatMap((row) =>
      row.database.hostResourceId ? [row.database.hostResourceId] : [],
    ),
  );

  const serverNames = await resolveServerNames(
    databaseRows.flatMap((row) =>
      row.resource.placementServerId ? [row.resource.placementServerId] : [],
    ),
  );

  const databases: Record<string, CurrentDatabase> = {};
  for (const row of databaseRows) {
    databases[row.resource.name] = {
      name: row.resource.name,
      engine: row.database.engine,
      publicEnabled: row.database.publicEnabled,
      previewBranching: row.database.previewBranching,
      extraEnv: row.database.extraEnv,
      host: row.database.hostResourceId
        ? (hostNames.get(row.database.hostResourceId) ?? null)
        : null,
      server: row.resource.placementServerId
        ? (serverNames.get(row.resource.placementServerId) ?? null)
        : null,
    };
  }

  const composes: Record<string, CurrentCompose> = {};
  for (const row of composeRows) {
    composes[row.name] = bindings.compose(row);
  }

  return { services, databases, composes };
}

/** Resource names for a set of host ids, keyed by id. Empty in for empty out:
 *  the common case is a project with no hosted databases at all. */
async function resolveHostNames(hostIds: ResourceId[]): Promise<Map<string, string>> {
  const unique = [...new Set(hostIds)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: resource.id, name: resource.name })
    .from(resource)
    .where(inArray(resource.id, unique));
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** Server names for a set of placement ids, keyed by id. The manifest names a
 *  machine, the row holds its id. */
async function resolveServerNames(serverIds: ServerId[]): Promise<Map<string, string>> {
  const unique = [...new Set(serverIds)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: server.id, name: server.name })
    .from(server)
    .where(inArray(server.id, unique));
  return new Map(rows.map((row) => [row.id, row.name]));
}
