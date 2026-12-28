/**
 * Which server a new database lives on.
 *
 * A database's volume is local to the node its engine first starts on, so the
 * first start IS the choice of where its data lives. Left unpinned, swarm made
 * that choice, and made it again on every reschedule, where the engine comes
 * up healthy on an empty volume. So a database is pinned before it first
 * starts, whether or not anybody picked a server.
 *
 * Nobody picked one: the control plane, the machine otterdeploy itself runs
 * on. It is the only server every install has, it cannot be removed from
 * under its databases, and preview branching works nowhere else
 * (environment/branch-placement.ts). An added server was usually added for
 * something in particular, and the platform does not know what, so putting a
 * database on one is the operator's call.
 *
 * A control plane that takes no workloads (drained, which is normal for a
 * dedicated manager) leaves no default worth guessing. With one server left it
 * is that one. With several, the create is refused with a request to name one:
 * a refusal costs a second attempt, a database on the wrong server costs a
 * backup and a restore.
 */

import type { Node } from "@otterdeploy/docker";
import type { OrganizationId, ServerId } from "@otterdeploy/shared/id";

import { Docker } from "@otterdeploy/docker";
import { Result, TaggedError } from "better-result";

import { listServersByOrg, type ServerRecord } from "../routers/server/queries";
import { isSwarmRuntime } from "../runtime";
import { isSchedulable, pickNodeForServer } from "../swarm/node-resolver";
import {
  CONTROL_PLANE_HOST,
  type PlacementNeedsSwarmError,
  resolveRunPlacementSeed,
  type UnknownPlacementServerError,
} from "./placement-seed";

/** No server was named and the platform will not guess one. */
export class DatabaseServerRequiredError extends TaggedError("DatabaseServerRequiredError")<{
  message: string;
}>() {
  constructor(args: { reason: string }) {
    super({
      message:
        `${args.reason} Choose the server this database runs on: ` +
        `its data stays on the machine it first starts on.`,
    });
  }
}

/** A database inside a shared server lives wherever that server does. */
export class HostedDatabasePlacementError extends TaggedError("HostedDatabasePlacementError")<{
  message: string;
}>() {
  constructor(args: { name: string }) {
    super({
      message:
        `"${args.name}" runs inside a shared database server, so it has no placement of its own: ` +
        `it lives on the machine that server runs on.`,
    });
  }
}

type HomeServer = Pick<ServerRecord, "id" | "name" | "host" | "hostname" | "buildServer">;

/**
 * The default for a cluster of `nodes`, or null for "leave it unpinned". Null
 * only when the cluster has a single usable node that no server row matches:
 * there is nowhere else the database could start. PURE.
 */
export function defaultDatabaseServer(input: {
  servers: readonly HomeServer[];
  nodes: readonly Node[];
}): Result<ServerId | null, DatabaseServerRequiredError> {
  const { servers, nodes } = input;
  const usable = servers.filter((s) => pickNodeForServer(nodes, s).kind === "resolved");

  const controlPlane = usable.find((s) => s.host === CONTROL_PLANE_HOST);
  if (controlPlane) return Result.ok(controlPlane.id);

  // A build server is not somewhere to run things unless it is asked for.
  const candidates = usable.filter((s) => !s.buildServer);
  if (candidates.length === 1) return Result.ok(candidates[0]?.id ?? null);
  if (nodes.filter(isSchedulable).length <= 1) return Result.ok(usable[0]?.id ?? null);

  const names = candidates.map((s) => `"${s.name}"`);
  return Result.err(
    new DatabaseServerRequiredError({
      reason:
        `The control plane isn't taking workloads, so there is no default server` +
        (names.length > 0 ? ` (available: ${names.join(", ")}).` : "."),
    }),
  );
}

/** Pin for a database nobody placed. Null on a runtime with one machine to
 *  start it on. */
export async function resolveDefaultDatabaseServer(
  organizationId: OrganizationId,
): Promise<Result<ServerId | null, DatabaseServerRequiredError>> {
  if (!isSwarmRuntime()) return Result.ok(null);
  const docker = Docker.fromEnv();
  try {
    const nodes = await docker.nodes.list({});
    if (nodes.isErr()) {
      return Result.err(
        new DatabaseServerRequiredError({
          reason: `Could not read the cluster's servers (${nodes.error.message}).`,
        }),
      );
    }
    return defaultDatabaseServer({
      servers: await listServersByOrg(organizationId),
      nodes: nodes.value,
    });
  } finally {
    docker.destroy();
  }
}

/**
 * The server a database about to be created is pinned to: the one asked for,
 * else the default. Refused when it is a database inside a shared server,
 * which has no container, no volume and so no placement of its own.
 */
export async function resolveNewDatabaseServer(input: {
  name: string;
  serverId: string | null | undefined;
  /** True for a logical database inside an existing server. */
  hosted: boolean;
  organizationId: OrganizationId;
}): Promise<
  Result<
    ServerId | null,
    | UnknownPlacementServerError
    | PlacementNeedsSwarmError
    | HostedDatabasePlacementError
    | DatabaseServerRequiredError
  >
> {
  if (input.hosted) {
    return input.serverId
      ? Result.err(new HostedDatabasePlacementError({ name: input.name }))
      : Result.ok(null);
  }
  const asked = await resolveRunPlacementSeed(input);
  if (asked.isErr()) return Result.err(asked.error);
  if (asked.value !== null) return Result.ok(asked.value);
  return resolveDefaultDatabaseServer(input.organizationId);
}
