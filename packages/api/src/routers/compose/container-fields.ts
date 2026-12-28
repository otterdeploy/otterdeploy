/** A compose service's `user` and its container keys, variables filled in, as
 *  its service row stores them. */
import type { ContainerOptions } from "@otterdeploy/shared/container-options";

import { type ParsedComposeService, readContainerOptions } from "../../stack/compose";
import { interpolate } from "./env";

/** `user:` filled in. `"${UID}:${GID}"` with neither set names nobody, and the
 *  engine would refuse it: the image's own user it is, as in Compose. */
function containerUserOf(svc: ParsedComposeService, vars: Record<string, string>): string | null {
  const user = svc.user === null ? "" : interpolate(svc.user, vars).trim();
  return /^:?$/.test(user) ? null : user;
}

export function containerFields(
  svc: ParsedComposeService,
  vars: Record<string, string>,
): { containerUser: string | null; containerOptions: ContainerOptions } {
  return {
    containerUser: containerUserOf(svc, vars),
    // What is wrong in them is said by ./stack-warnings.ts.
    containerOptions: readContainerOptions(svc.container, (text) => interpolate(text, vars))
      .options,
  };
}
