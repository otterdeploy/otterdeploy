import type { NetbirdClient } from "./netbird";

import {
  assertOwned,
  matchesService,
  PrivateAccessError,
  privateRequest,
  type PrivateEndpoint,
  type RemoteService,
} from "./netbird-services";

type Intent = Pick<PrivateEndpoint, "id" | "domain" | "clusterId" | "suffix"> & {
  remoteId: string | null;
};

async function findOwned(client: NetbirdClient, intent: Intent, withdrawing = false) {
  if (intent.remoteId) {
    const remote = await client.getService(intent.remoteId);
    if (remote) {
      assertOwned(remote, intent);
      return remote;
    }
  }
  // Recover a POST whose response or database commit was lost. The random
  // binding UUID is independent of the public-facing random DNS label.
  const matches = (await client.listServices()).filter(
    (s) => s.domain.toLowerCase() === intent.domain,
  );
  if (!matches.length) return null;
  // A named request can collide with an independently managed service.
  // Allow cancelling the unfulfilled request without touching that service.
  if (
    withdrawing &&
    !intent.remoteId &&
    !matches.some((s) => s.name === "OtterDeploy · " + intent.id)
  )
    return null;
  const [match] = matches;
  if (
    !match ||
    matches.length !== 1 ||
    match.name !== "OtterDeploy · " + intent.id ||
    (intent.remoteId && match.id !== intent.remoteId)
  ) {
    throw new PrivateAccessError("The NetBird hostname is already in use. No service was adopted.");
  }
  const remote = await client.getService(match.id);
  if (!remote) throw new PrivateAccessError("NetBird returned inconsistent service records.");
  assertOwned(remote, intent);
  return remote;
}

async function confirm(
  client: NetbirdClient,
  id: string,
  target: PrivateEndpoint,
  enabled: boolean,
) {
  const actual = await client.getService(id);
  if (!actual || !matchesService(actual, target, enabled)) {
    // matchesService verifies ownership first. Don't leave a freshly written
    // route serving a wider audience or a different upstream while we retry.
    if (enabled && actual?.enabled) {
      await client.writeService(id, privateRequest(target, false));
      const paused = await client.getService(id);
      if (paused) assertOwned(paused, target);
      if (paused?.enabled)
        throw new PrivateAccessError(
          "Could not suspend a mismatched NetBird route. Disable it in NetBird now.",
        );
    }
    throw new PrivateAccessError(
      "NetBird did not confirm the requested private route. Review its settings.",
    );
  }
  if (enabled && actual.meta.status !== "active")
    throw new PrivateAccessError("Waiting for NetBird to activate the service and certificate.");
}

export async function publishPrivate(
  client: NetbirdClient,
  intent: Intent & PrivateEndpoint,
  remember: (id: string) => Promise<void>,
) {
  const current = await findOwned(client, intent);
  if (current && matchesService(current, intent)) {
    if (current.id !== intent.remoteId) await remember(current.id);
    if (current.meta.status !== "active")
      throw new PrivateAccessError("Waiting for NetBird to activate the service and certificate.");
    return;
  }
  if (current && !intent.remoteId) {
    if (current.enabled && current.access_groups.some((g) => !intent.groupIds.includes(g)))
      await disable(client, intent, current);
    throw new PrivateAccessError(
      "An unconfirmed NetBird service differs from the requested route. Review it before retrying.",
    );
  }
  const id = await client.writeService(current?.id ?? null, privateRequest(intent));
  if (id !== intent.remoteId) await remember(id);
  await confirm(client, id, intent, true);
}

function previousTarget(intent: Intent, remote: RemoteService) {
  const target = remote.targets[0];
  if (!target)
    throw new PrivateAccessError("Missing NetBird target. Review the service before removal.");
  return { ...intent, host: target.host, port: target.port, groupIds: remote.access_groups };
}

async function disable(client: NetbirdClient, intent: Intent, remote: RemoteService) {
  if (!remote.enabled) return;
  const target = previousTarget(intent, remote);
  await client.writeService(remote.id, privateRequest(target, false));
  await confirm(client, remote.id, target, false);
}

// A failed rollout normally preserves the previous working mapping. If a
// group lost permission in the meantime, close it until the new mapping can
// be verified. No new audience is granted access to the old deployment.
export async function suspendRevoked(
  client: NetbirdClient,
  intent: Intent & { groupIds: string[] },
  unsafeTarget = false,
) {
  // A lost create response may have left an active service without a saved ID.
  const remote = await findOwned(client, intent);
  if (
    remote?.enabled &&
    (unsafeTarget || remote.access_groups.some((g) => !intent.groupIds.includes(g)))
  ) {
    await disable(client, intent, remote);
  }
}

export async function withdrawPrivate(client: NetbirdClient, intent: Intent) {
  const remote = await findOwned(client, intent, true);
  if (!remote) return;
  await disable(client, intent, remote);
  await client.deleteService(remote.id);
  if (await client.getService(remote.id))
    throw new PrivateAccessError("NetBird has not confirmed removal yet.");
}
