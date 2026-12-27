/**
 * One status page's editor. Its own route (the `_` keeps it out of the
 * Monitoring tabs layout) so the page has room, and so a link to it is a link
 * to the page rather than to a tab with a selection.
 */
import { idSchema } from "@otterdeploy/shared/id";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";

import { StatusPageEditor } from "@/features/monitoring/status-page-editor";
import { Page, PageHeader } from "@/shared/components/page";
import { orpc } from "@/shared/server/orpc";

export const Route = createFileRoute("/_app/$orgSlug/_shell/monitoring/status-pages/$pageId")({
  staticData: { crumb: "Status page" },
  params: {
    parse: ({ pageId }) => {
      const parsed = idSchema.statusPage.safeParse(pageId);
      if (!parsed.success) throw notFound();
      return { pageId: parsed.data };
    },
    stringify: ({ pageId }) => ({ pageId }),
  },
  component: RouteComponent,
});

function RouteComponent() {
  const { orgSlug, pageId } = Route.useParams();
  const page = useQuery(orpc.monitoring.statusPages.get.queryOptions({ input: { id: pageId } }));
  return (
    <Page width="narrow">
      <PageHeader
        title={page.data?.name ?? "Status page"}
        description={
          <Link
            to="/$orgSlug/monitoring"
            params={{ orgSlug }}
            search={{ tab: "status-pages" }}
            className="underline-offset-4 hover:underline"
          >
            All status pages
          </Link>
        }
      />
      <StatusPageEditor pageId={pageId} />
    </Page>
  );
}
