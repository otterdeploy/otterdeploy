import { omitUndefined } from "@otterdeploy/shared/object";

import { read, recorded, scopeOf, settle, target, write } from "./access";
import { createCheck, deleteCheck, listChecks, updateCheck } from "./queries-checks";

export const checksRouter = {
  list: read.checks.list.handler(({ context }) => listChecks(scopeOf(context))),
  create: write.checks.create.handler(async ({ input, context }) =>
    recorded(context, "health_check", await createCheck(scopeOf(context), input)),
  ),
  update: write.checks.update.handler(async ({ input, context, errors }) => {
    const { id, version, ...patch } = input;
    target(context, "health_check", id);
    const outcome = await updateCheck(scopeOf(context), id, version, omitUndefined(patch));
    if (outcome.kind === "invalid") throw errors.BAD_REQUEST({ message: outcome.message });
    return settle(outcome, errors, context);
  }),
  delete: write.checks.delete.handler(async ({ input, context, errors }) => {
    target(context, "health_check", input.id);
    const outcome = await deleteCheck(scopeOf(context), input.id, input.version);
    return { id: settle(outcome, errors, context) };
  }),
};
