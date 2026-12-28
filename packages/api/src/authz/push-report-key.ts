/**
 * An API key that holds `push:report` and nothing else may call exactly one
 * procedure.
 *
 * Without this it could still read: a procedure that needs only an
 * organization and no particular permission (the project list, deployments,
 * servers) answers any of that organization's keys. That is right for a key
 * somebody made to work with the API. This one lives in a CI system, where the
 * workflows of a whole repository can use it, so a leaked one must be worth no
 * more than a push report.
 */
import { ORPCError, os as orpc } from "@orpc/server";

import type { Context } from "../context";
import type { ApiKeyActor } from "./actor";

const REPORT_PUSH = "git.reportPush";

function isPushReportKey(key: Pick<ApiKeyActor, "permissions"> | null): boolean {
  if (!key?.permissions) return false;
  const granted = Object.entries(key.permissions).filter(([, actions]) => actions.length > 0);
  return granted.length > 0 && granted.every(([resource]) => resource === "push");
}

/** Applied to every procedure, whatever else guards it. */
export const confinePushReportKey = orpc
  .$context<Context>()
  .middleware(async ({ context, path, next }) => {
    if (isPushReportKey(context.apiKey) && path.join(".") !== REPORT_PUSH) {
      throw new ORPCError("FORBIDDEN", {
        status: 403,
        message: "This API key can only report pushes.",
      });
    }
    return next();
  });
