/**
 * Pin a database to one machine.
 *
 * This is the case placement exists for, and the case it's most dangerous in.
 * A database's volume is local to whatever node it started on. Docker Swarm
 * will happily schedule the engine somewhere else and hand it a brand-new
 * empty volume: the container comes up healthy, the connection succeeds, and
 * the data is simply gone from the application's point of view. Nothing in the
 * runtime treats that as an error.
 *
 * So the rules here are stricter than for a stateless service:
 *
 *   - Pinning an UNDEPLOYED database is free. There is no volume yet, and this
 *     is the moment to choose where it lives.
 *   - Pinning a deployed database to the node it is ALREADY on is free, and is
 *     in fact the thing every operator should do: it converts an accident into
 *     a guarantee, and stops a later reschedule from moving it off its data.
 *     Nothing restarts either (swarm/pin-in-place.ts).
 *   - MOVING a deployed database is refused unless the caller acknowledges
 *     it, because the volume does not follow. The honest sequence is
 *     back up → move → restore, and the refusal says so.
 *
 * After a move, the restart is what actually applies the constraint; without it
 * the pin is only a record of intent.
 *
 * A database created today is pinned before it first starts
 * (lib/database-home.ts), so the unpinned ones left are those created earlier.
 */

import type { OrganizationId, ProjectId, ResourceId, ServerId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { Result, TaggedError } from "better-result";

import { HostedDatabasePlacementError } from "../../lib/database-home";
import {
  type PlacementNeedsSwarmError,
  resolveRunPlacementSeed,
  type UnknownPlacementServerError,
} from "../../lib/placement-seed";
import { isSwarmRuntime } from "../../runtime";
import { pinServiceInPlace } from "../../swarm/pin-in-place";
import { resolvePlacementForProject } from "../../swarm/resolve-placement";
import { setResourcePlacement } from "../service/queries";
import { ProjectNotFoundError } from "./errors";
import { syncManifestDatabaseServer } from "./manifest-env-sync";
import { restartDatabaseResource } from "./postgres";
import { getProjectInOrg } from "./queries";
import {
  type DatabaseResourceRecord,
  getDatabaseResourceRecord,
} from "./queries/postgres-resource";
import { buildContainerName } from "./view-helpers";

/**
 * A move was refused because the database has data on its current node. Not a
 * hard stop (the caller can acknowledge and proceed) but never implicit.
 */
export class DatabaseMoveDataLossError extends TaggedError("DatabaseMoveDataLossError")<{
  message: string;
  resourceId: ResourceId;
}>() {
  constructor(args: { resourceId: ResourceId; name: string }) {
    super({
      resourceId: args.resourceId,
      message:
        `"${args.name}" has data on its current machine and that volume will NOT move with it. ` +
        `Starting it on another node gives it an empty database. Back it up, move it, then restore ` +
        `into the moved database, or acknowledge this to move it empty.`,
    });
  }
}

class DatabaseResourceNotFoundError extends TaggedError("DatabaseResourceNotFoundError")<{
  message: string;
  resourceId: ResourceId;
}>() {
  constructor(args: { resourceId: ResourceId }) {
    super({ resourceId: args.resourceId, message: `database ${args.resourceId} not found` });
  }
}

export interface SetDatabasePlacementInput {
  projectId: ProjectId;
  resourceId: ResourceId;
  organizationId: OrganizationId;
  /** Server to pin to, or null to release it back to the scheduler. */
  serverId: string | null;
  /** Explicit consent to start empty on the new machine. */
  acknowledgeDataLoss?: boolean;
}

/** Write the pin, and carry it into a saved manifest that declares one. */
async function recordPlacement(
  input: SetDatabasePlacementInput,
  record: DatabaseResourceRecord,
  serverId: ServerId | null,
): Promise<void> {
  await setResourcePlacement(input.resourceId, serverId);
  await syncManifestDatabaseServer(
    { projectId: input.projectId, organizationId: input.organizationId },
    record.resource,
    serverId,
  );
}

/** Pin a running database to `serverId` if that is the machine it is on now.
 *  False when it is not, or when that cannot be told: the caller then treats
 *  the request as the move it might be. */
async function pinWhereItRuns(
  input: {
    record: DatabaseResourceRecord;
    project: { id: ProjectId; slug: string };
    serverId: ServerId;
  },
  log: RequestLogger,
): Promise<boolean> {
  if (!isSwarmRuntime()) return false;
  const { resource, database } = input.record;
  const { nodeId } = await resolvePlacementForProject({
    placementServerId: input.serverId,
    projectId: input.project.id,
    resourceName: resource.name,
    stateful: false,
  });
  if (!nodeId) return false;
  const pinned = await pinServiceInPlace({
    nodeId,
    serviceName: buildContainerName({
      engine: database.engine,
      projectSlug: input.project.slug,
      resourceName: resource.name,
      stored: database.serviceName,
    }),
  });
  if (pinned.isErr()) {
    log.set({ databasePinInPlace: { resource: resource.name, error: pinned.error.message } });
  }
  return pinned.unwrapOr(false);
}

export async function setDatabasePlacement(
  input: SetDatabasePlacementInput,
  log: RequestLogger,
): Promise<
  Result<
    { placementServerId: string | null; restarted: boolean },
    | ProjectNotFoundError
    | DatabaseResourceNotFoundError
    | DatabaseMoveDataLossError
    | UnknownPlacementServerError
    | PlacementNeedsSwarmError
    | HostedDatabasePlacementError
  >
> {
  // The project must be the caller's: the record lookup below is scoped to the
  // project only, not to the organization.
  const project = await getProjectInOrg({
    projectId: input.projectId,
    organizationId: input.organizationId,
  });
  if (!project) return Result.err(new ProjectNotFoundError({ projectId: input.projectId }));

  const record = await getDatabaseResourceRecord(input.projectId, input.resourceId);
  if (!record) {
    return Result.err(new DatabaseResourceNotFoundError({ resourceId: input.resourceId }));
  }

  // Its machine is its host's: a pin here would be written down and then
  // never read.
  if (record.database.hostResourceId) {
    return Result.err(new HostedDatabasePlacementError({ name: record.resource.name }));
  }

  // The target must be a server of the caller's own organization; an id that
  // is not a server, is another organization's, or does not exist fail alike.
  // And one the runtime can start the engine on: plain Docker runs it on the
  // control plane whatever the pin says, so a worker pin would be a record of
  // a placement that never happens.
  const target = await resolveRunPlacementSeed({
    serverId: input.serverId,
    organizationId: input.organizationId,
  });
  if (target.isErr()) return Result.err(target.error);

  const current = record.resource.placementServerId ?? null;
  if (current === target.value) {
    return Result.ok({ placementServerId: current, restarted: false });
  }

  // "Deployed" means a volume exists on some node. A draft database has
  // nothing to lose, so pinning it is just choosing where it will be born.
  const deployed = record.resource.status !== "draft";

  // Where it already runs: nothing moves, so there is nothing to acknowledge
  // and nothing to restart.
  if (deployed && target.value !== null) {
    const pinned = await pinWhereItRuns({ record, project, serverId: target.value }, log);
    if (pinned) {
      await recordPlacement(input, record, target.value);
      return Result.ok({ placementServerId: target.value, restarted: false });
    }
  }

  if (deployed && !input.acknowledgeDataLoss) {
    return Result.err(
      new DatabaseMoveDataLossError({
        resourceId: input.resourceId,
        name: record.resource.name,
      }),
    );
  }

  await recordPlacement(input, record, target.value);
  log.set({
    databasePlacement: {
      resource: record.resource.name,
      from: current,
      to: target.value,
      deployed,
      acknowledged: input.acknowledgeDataLoss ?? false,
    },
  });

  // A draft has no running service to restart. The pin applies on its first
  // deploy. Restarting one would just fail against a service that isn't there.
  if (!deployed) {
    return Result.ok({ placementServerId: target.value, restarted: false });
  }

  const restarted = await restartDatabaseResource(
    {
      projectId: input.projectId,
      resourceId: input.resourceId,
      organizationId: input.organizationId,
    },
    log,
  );
  if (restarted.isErr()) {
    // The pin is already recorded and correct; only the rollout failed. Report
    // it rather than reverting, reverting would leave the database pinned to a
    // machine the operator has decided against.
    return Result.err(new DatabaseResourceNotFoundError({ resourceId: input.resourceId }));
  }

  return Result.ok({ placementServerId: target.value, restarted: true });
}
