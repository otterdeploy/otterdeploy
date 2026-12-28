import type { StackGrants } from "./grants";
import type { ParsedComposeService } from "./types";

import { mayAdd } from "../../lib/capabilities";
import { isGrantableHostBind } from "../../lib/host-binds";
import { readContainerOptions } from "./container-options";

/** What these services ask for that the stack has not been allowed. */
export function missingGrants(
  services: readonly Pick<ParsedComposeService, "volumes" | "container">[],
  held: StackGrants,
): StackGrants {
  const asked = services.flatMap((svc) => readContainerOptions(svc.container).options.capAdd ?? []);
  const wantsSocket = services.some((svc) =>
    svc.volumes.some((v) => v.type === "bind" && isGrantableHostBind(v.source ?? "")),
  );
  return {
    dockerSocket: wantsSocket && !held.dockerSocket,
    capabilities: [...new Set(asked)].filter((cap) => !mayAdd(cap, held.capabilities)),
  };
}
