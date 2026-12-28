/** What a stack's compose file asks for and does not get. */
import type { ContainerOptions } from "@otterdeploy/shared/container-options";

import { db } from "@otterdeploy/db";
import { serviceResource } from "@otterdeploy/db/schema/project";
import { eq } from "drizzle-orm";

import type { ComposeRecord } from "./queries";

import {
  composeSwarmServiceName,
  type ParsedCompose,
  type ParsedComposeService,
  readContainerOptions,
} from "../../stack/compose";
import { withoutGrantNotices } from "../../stack/compose/grants";
import { interpolate } from "./env";
import { stackGrants } from "./grants";
import { hostnameNotice, withSettledHostname } from "./stack-hostname";

/** A git stack's binds come out of its repo (./repo-binds.ts). */
function bindsWithoutFiles(services: ParsedComposeService[], compose: ComposeRecord["compose"]) {
  if (compose.source !== "inline" || compose.files.length > 0) return [];
  return services.flatMap((svc) =>
    svc.volumes
      .filter((mount) => mount.type === "bind" && mount.source?.startsWith("."))
      .map(
        (mount) =>
          `service "${svc.name}": \`${mount.source}\` is not mounted. This stack is a compose ` +
          "file only, with no files beside it",
      ),
  );
}

/** What each service of the stack was last deployed with, by service name. */
async function storedOptions(compose: ComposeRecord["compose"]) {
  const rows = await db
    .select({ name: serviceResource.serviceName, options: serviceResource.containerOptions })
    .from(serviceResource)
    .where(eq(serviceResource.stackId, compose.resourceId));
  return new Map<string, ContainerOptions | null>(rows.map((row) => [row.name, row.options]));
}

/** The parser's warnings, less what it could not know about this stack, plus
 *  what it could not see. With `vars`, what depends on a variable as well. */
export async function stackWarnings(
  parsed: Pick<ParsedCompose, "services" | "warnings">,
  compose: ComposeRecord["compose"],
  vars?: Record<string, string>,
): Promise<string[]> {
  const stored = await storedOptions(compose);
  const fill = vars && ((text: string) => interpolate(text, vars));
  const ofServices = parsed.services.flatMap((svc) => {
    const { options, problems } = readContainerOptions(svc.container, fill);
    const settled = withSettledHostname(
      options,
      stored.get(composeSwarmServiceName(compose.stackName, svc.name)),
    );
    return [
      ...problems.map((problem) => `service "${svc.name}": ${problem}`),
      ...(settled.hostnameNotApplied ? [hostnameNotice(svc.name, settled.hostnameNotApplied)] : []),
    ];
  });
  const all = [...parsed.warnings, ...ofServices, ...bindsWithoutFiles(parsed.services, compose)];
  return withoutGrantNotices([...new Set(all)], stackGrants(compose));
}
