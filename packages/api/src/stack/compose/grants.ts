/**
 * What a compose file asks for that an installation administrator has to allow
 * for the stack first. The parser has no stack and cannot know what was
 * allowed: it says what is needed, and whoever knows the grants drops the
 * notices that are answered.
 */
import { mayAdd } from "../../lib/capabilities";

export interface StackGrants {
  dockerSocket: boolean;
  /** Linux capabilities beyond Docker's own set (lib/capabilities.ts). */
  capabilities: readonly string[];
}

export const HOST_PATH_NOTICE =
  "is mounted only after an installation administrator grants this stack access to it. " +
  "It is root on the host.";

export function capabilityNotice(capability: string): string {
  return `\`cap_add: ${capability}\` is left out until an installation administrator allows it for this stack`;
}

const CAPABILITY_NOTICE = /`cap_add: (\w+)` is left out until an installation administrator/;

export function withoutGrantNotices(warnings: readonly string[], grants: StackGrants): string[] {
  return warnings.filter((warning) => {
    if (warning.endsWith(HOST_PATH_NOTICE)) return !grants.dockerSocket;
    const capability = CAPABILITY_NOTICE.exec(warning)?.[1];
    return capability === undefined || !mayAdd(capability, grants.capabilities);
  });
}
