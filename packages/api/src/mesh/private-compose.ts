import type { ResourceId } from "@otterdeploy/shared/id";

import type { ParsedCompose } from "../stack/compose";
import type { ComposeManifest } from "../stack/manifest";
import type { PrivateProjectRef, PrivateTx } from "./private-project";

import { PrivateAccessError } from "./netbird-services";
import { saveServiceAccess } from "./private-bindings";

// Commit the guards with the parent row, before either an inline deploy
// or a build worker can create a child with a published port.
export function privateStackSeed(
  args: PrivateProjectRef & { spec: ComposeManifest },
  parsed?: ParsedCompose,
) {
  const entries = Object.entries(args.spec.services ?? {}).flatMap(([child, svc]) =>
    svc.network && svc.network.enabled !== false ? [[child, svc.network] as const] : [],
  );
  if (!entries.length) return undefined;
  return async (tx: PrivateTx, resourceId: ResourceId) => {
    for (const [child, network] of entries) {
      if (parsed) validateChild(parsed, child, network.targetPort);
      const { projectId, organizationId } = args;
      await saveServiceAccess(tx, { projectId, organizationId, resourceId, child }, network);
    }
  };
}

function validateChild(parsed: ParsedCompose, child: string, requested?: number) {
  const service = parsed.services.find((s) => s.name === child);
  if (!service)
    throw new PrivateAccessError("Private service missing from the Compose file: " + child);
  if (service.ports.some((p) => p.protocol !== "tcp"))
    throw new PrivateAccessError(
      "Remove published UDP ports from the private Compose service " + child + ".",
    );
  const ports = new Set(service.ports.map((p) => p.target));
  if (requested === undefined ? ports.size !== 1 : !ports.has(requested))
    throw new PrivateAccessError(
      "Declare one HTTP target or select a declared network.targetPort for " + child + ".",
    );
}
