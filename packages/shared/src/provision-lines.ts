/**
 * The one line of a server provisioning run that means the run succeeded.
 *
 * Steps inside a run report their own successes with a leading check mark
 * (firewall applied, edge proxy running, manager admits the node). Those are
 * progress, not the outcome: only this line, emitted after the node is
 * verified, says the server is ready. The API emits it and the web matches it,
 * so both sides import it from here.
 */
export const PROVISION_READY_LINE = "✓ server ready";

/** True for the run's own success line, false for a step's check-mark line. */
export function isProvisionReadyLine(line: string): boolean {
  return line.startsWith(PROVISION_READY_LINE);
}
