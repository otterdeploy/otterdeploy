/**
 * Whether a stack's service gets the `hostname` its file names.
 *
 * The key was not honoured at first: a container had the name of its service,
 * and an app that files its data under its hostname (RabbitMQ) did so under
 * that one. Taking the file's name on the next redeploy would start such an app
 * empty, beside its own data. So a service that ran before then keeps the name
 * it has, and is told; one created since has the file's from its first start.
 */
import type { ContainerOptions } from "@otterdeploy/shared/container-options";

/** `stored` is what the service's row has: null when it was last deployed
 *  before the key was honoured, undefined when there is no row yet. */
export function withSettledHostname(
  options: ContainerOptions,
  stored: ContainerOptions | null | undefined,
): ContainerOptions {
  const { hostname, ...rest } = options;
  if (hostname === undefined || stored === undefined) return options;
  // Another name than the one held back is a decision made since.
  const heldBack = stored === null || stored.hostnameNotApplied === hostname;
  return heldBack ? { ...rest, hostnameNotApplied: hostname } : options;
}

export function hostnameNotice(service: string, hostname: string): string {
  return (
    `service "${service}": \`hostname: ${hostname}\` is not applied, because this service already ` +
    "runs under another name and an app that files its data under its hostname would start " +
    "empty. To apply it anyway, remove the line, redeploy, and add it again"
  );
}
