/**
 * The runtime this install deploys with (DEPLOY_RUNTIME on the server), read
 * off `server.swarmNodes`: that endpoint is org-scoped, so any member gets the
 * same answer. Copy that names the runtime reads it here instead of assuming
 * one.
 *
 * Pure (no collection import) so the copy can be tested without a store.
 */

export type DeployRuntime = "swarm" | "docker" | "otterd";

/** `null` until the first read lands: say nothing rather than guess. A row
 *  persisted by an older build has no `runtime` either. */
export function deployRuntime(
  view: { runtime?: DeployRuntime } | null | undefined,
): DeployRuntime | null {
  return view?.runtime ?? null;
}

const DESCRIPTION_KEYS = {
  swarm: "servers.nodeDescription",
  docker: "servers.nodeDescriptionDocker",
  otterd: "servers.nodeDescriptionOtterd",
} as const;

/** The Servers page subtitle, per runtime (pluralised by `count`). */
export function serversDescriptionKey(runtime: DeployRuntime | null) {
  return runtime ? DESCRIPTION_KEYS[runtime] : ("servers.nodeDescriptionPending" as const);
}

/** The wizard's sentence for how a new service runs here, or null while the
 *  runtime is unknown. Plain Docker runs exactly one container per service
 *  (the driver ignores replicas above one), so it never promises replicas. */
export function runtimeNoteKey(replicas: number, runtime: DeployRuntime | null) {
  switch (runtime) {
    case "swarm":
      return "projects.applyNote.swarm" as const;
    case "otterd":
      return "projects.applyNote.otterd" as const;
    case "docker":
      return replicas > 1
        ? ("projects.applyNote.dockerSingle" as const)
        : ("projects.applyNote.docker" as const);
    case null:
      return null;
  }
}
