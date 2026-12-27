import { omitUndefined } from "@otterdeploy/shared/object";

import { read, recorded, scopeOf, settle, target, write } from "./access";
import {
  createMaintenance,
  deleteMaintenance,
  listMaintenance,
  updateMaintenance,
} from "./queries-maintenance";

export const maintenanceRouter = {
  list: read.maintenance.list.handler(({ context }) => listMaintenance(scopeOf(context))),
  create: write.maintenance.create.handler(async ({ input, context, errors }) => {
    const outcome = await createMaintenance(scopeOf(context), input);
    if (outcome.kind === "foreign-reference") throw errors.FORBIDDEN();
    return recorded(context, "maintenance_window", outcome.row);
  }),
  update: write.maintenance.update.handler(async ({ input, context, errors }) => {
    const { id, version, ...patch } = input;
    target(context, "maintenance_window", id);
    const outcome = await updateMaintenance(scopeOf(context), id, version, omitUndefined(patch));
    if (outcome.kind === "foreign-reference") throw errors.FORBIDDEN();
    if (outcome.kind === "inverted-range") throw errors.BAD_REQUEST();
    return settle(outcome, errors, context);
  }),
  delete: write.maintenance.delete.handler(async ({ input, context, errors }) => {
    target(context, "maintenance_window", input.id);
    const outcome = await deleteMaintenance(scopeOf(context), input.id, input.version);
    return { id: settle(outcome, errors, context) };
  }),
};
