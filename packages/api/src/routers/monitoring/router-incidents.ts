import { omitUndefined } from "@otterdeploy/shared/object";

import { read, recorded, scopeOf, settle, target, write } from "./access";
import {
  addIncidentUpdate,
  createIncident,
  deleteIncident,
  getIncidentDetail,
  listIncidents,
  updateIncident,
} from "./queries-incidents";

export const incidentsRouter = {
  list: read.incidents.list.handler(({ context }) => listIncidents(scopeOf(context))),
  get: read.incidents.get.handler(async ({ input, context, errors }) => {
    const row = await getIncidentDetail(scopeOf(context), input.id);
    if (!row) throw errors.NOT_FOUND();
    return row;
  }),
  create: write.incidents.create.handler(async ({ input, context, errors }) => {
    const outcome = await createIncident(scopeOf(context), input);
    if (outcome.kind === "foreign-reference") throw errors.FORBIDDEN();
    return recorded(context, "incident", outcome.row);
  }),
  update: write.incidents.update.handler(async ({ input, context, errors }) => {
    const { id, version, ...patch } = input;
    target(context, "incident", id);
    const outcome = await updateIncident(scopeOf(context), id, version, omitUndefined(patch));
    if (outcome.kind === "foreign-reference") throw errors.FORBIDDEN();
    return settle(outcome, errors, context);
  }),
  addUpdate: write.incidents.addUpdate.handler(async ({ input, context, errors }) => {
    target(context, "incident", input.incidentId);
    const outcome = await addIncidentUpdate(scopeOf(context), input.incidentId, input.version, {
      status: input.status,
      message: input.message,
    });
    return settle(outcome, errors, context);
  }),
  delete: write.incidents.delete.handler(async ({ input, context, errors }) => {
    target(context, "incident", input.id);
    const outcome = await deleteIncident(scopeOf(context), input.id, input.version);
    return { id: settle(outcome, errors, context) };
  }),
};
