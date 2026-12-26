import type { ParsedComposeService } from "../../stack/compose";
import type { StackReconcileContext } from "./reconcile";

import { allowedHostBind, isGrantableHostBind } from "../../lib/host-binds";

/** Host paths this service asks for that its stack has no grant to mount. */
export function ungrantedHostBinds(
  svc: ParsedComposeService,
  ctx: Pick<StackReconcileContext, "hostBindGrants">,
): string[] {
  return svc.volumes.flatMap((v) =>
    v.type === "bind" &&
    v.source &&
    isGrantableHostBind(v.source) &&
    !allowedHostBind(v.source, ctx.hostBindGrants)
      ? [v.source]
      : [],
  );
}
