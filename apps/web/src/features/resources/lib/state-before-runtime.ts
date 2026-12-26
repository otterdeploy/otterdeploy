/**
 * Before the live runtime answers, say what the graph node says: its pill is
 * the latest deployment's status, so a settled `running` deploy reads as
 * running here too rather than as a blank (or worse, "not deployed") beside
 * a green node. Anything the deployment cannot vouch for stays unknown.
 */
export function stateBeforeRuntime(dep: string | null | undefined) {
  switch (dep) {
    case null:
      return { tone: "pending", label: "not deployed", why: null } as const;
    case "running":
      return { tone: "running", label: "running", why: null } as const;
    case "paused":
      return { tone: "paused", label: "paused", why: null } as const;
    default:
      return null;
  }
}
