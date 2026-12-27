import { omitUndefined } from "@otterdeploy/shared/object";

import {
  publish,
  read,
  recorded,
  removed,
  scopeOf,
  settle,
  subscribers,
  target,
  write,
} from "./access";
import { createComponent, deleteComponent, updateComponent } from "./queries-components";
import {
  addDomain,
  addSubscriber,
  listSubscribers,
  removeDomain,
  removeSubscriber,
} from "./queries-page-parts";
import {
  createStatusPage,
  deleteStatusPage,
  getStatusPageDetail,
  listStatusPages,
  publishPage,
  unpublishPage,
  updateStatusPage,
} from "./queries-pages";

export const statusPagesRouter = {
  list: read.statusPages.list.handler(({ context }) => listStatusPages(scopeOf(context))),
  get: read.statusPages.get.handler(async ({ input, context, errors }) => {
    const page = await getStatusPageDetail(scopeOf(context), input.id);
    if (!page) throw errors.NOT_FOUND();
    return page;
  }),
  create: write.statusPages.create.handler(async ({ input, context, errors }) => {
    const outcome = await createStatusPage(scopeOf(context), input);
    if (outcome.kind === "duplicate") throw errors.CONFLICT();
    return recorded(context, "status_page", outcome.row);
  }),
  update: write.statusPages.update.handler(async ({ input, context, errors }) => {
    const { id, version, ...patch } = input;
    target(context, "status_page", id);
    const outcome = await updateStatusPage(scopeOf(context), id, version, omitUndefined(patch));
    if (outcome.kind === "duplicate") {
      throw errors.CONFLICT({ message: "A status page with this slug already exists." });
    }
    return settle(outcome, errors, context);
  }),
  delete: write.statusPages.delete.handler(async ({ input, context, errors }) => {
    target(context, "status_page", input.id);
    const outcome = await deleteStatusPage(scopeOf(context), input.id, input.version);
    return { id: settle(outcome, errors, context) };
  }),
  publish: publish.statusPages.publish.handler(async ({ input, context, errors }) => {
    target(context, "status_page", input.id);
    const outcome = await publishPage(scopeOf(context), input.id, input.version);
    if (outcome.kind === "not-public") throw errors.PRECONDITION_FAILED();
    return settle(outcome, errors, context);
  }),
  unpublish: publish.statusPages.unpublish.handler(async ({ input, context, errors }) => {
    target(context, "status_page", input.id);
    return settle(await unpublishPage(scopeOf(context), input.id, input.version), errors, context);
  }),

  components: {
    create: write.statusPages.components.create.handler(async ({ input, context, errors }) => {
      const outcome = await createComponent(scopeOf(context), input);
      if (outcome.kind === "foreign-reference") throw errors.FORBIDDEN();
      if (outcome.kind !== "created") throw errors.NOT_FOUND();
      return recorded(context, "status_page_component", outcome.row);
    }),
    update: write.statusPages.components.update.handler(async ({ input, context, errors }) => {
      const { id, version, ...patch } = input;
      target(context, "status_page_component", id);
      const outcome = await updateComponent(scopeOf(context), id, version, patch);
      if (outcome.kind === "foreign-reference") throw errors.FORBIDDEN();
      return settle(outcome, errors, context);
    }),
    delete: write.statusPages.components.delete.handler(async ({ input, context, errors }) => {
      target(context, "status_page_component", input.id);
      const outcome = await deleteComponent(scopeOf(context), input.id, input.version);
      return { id: settle(outcome, errors, context) };
    }),
  },

  domains: {
    add: write.statusPages.domains.add.handler(async ({ input, context, errors }) => {
      const outcome = await addDomain(scopeOf(context), input);
      if (outcome.kind === "missing") throw errors.NOT_FOUND();
      if (outcome.kind === "duplicate") throw errors.CONFLICT();
      return recorded(context, "status_page_domain", outcome.row);
    }),
    remove: write.statusPages.domains.remove.handler(async ({ input, context, errors }) => {
      target(context, "status_page_domain", input.id);
      return removed(await removeDomain(scopeOf(context), input.id), input.id, errors, context);
    }),
  },

  subscribers: {
    list: subscribers.statusPages.subscribers.list.handler(async ({ input, context, errors }) => {
      const rows = await listSubscribers(scopeOf(context), input.statusPageId);
      if (!rows) throw errors.NOT_FOUND();
      return rows;
    }),
    add: subscribers.statusPages.subscribers.add.handler(async ({ input, context, errors }) => {
      const outcome = await addSubscriber(scopeOf(context), input);
      if (outcome.kind === "missing") throw errors.NOT_FOUND();
      if (outcome.kind === "duplicate") throw errors.CONFLICT();
      // The address itself is personal data and stays out of the wide event.
      return recorded(context, "status_page_subscriber", outcome.row);
    }),
    remove: subscribers.statusPages.subscribers.remove.handler(
      async ({ input, context, errors }) => {
        target(context, "status_page_subscriber", input.id);
        return removed(
          await removeSubscriber(scopeOf(context), input.id),
          input.id,
          errors,
          context,
        );
      },
    ),
  },
};
