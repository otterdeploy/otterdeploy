/**
 * One status page: its settings form, then its components, custom domains and
 * (for admins and owners) subscribers. Publish / unpublish sit in the header.
 *
 * Settings save on submit with the page's `version`; a conflict reads as the
 * server's own message beside the form.
 */
import { type StatusPageId } from "@otterdeploy/shared/id";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";

import { Alert, AlertDescription } from "@/shared/components/ui/alert";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { orpc } from "@/shared/server/orpc";

import { ComponentsSection } from "./status-page-components";
import { DomainsSection } from "./status-page-domains";
import { PublishBar } from "./status-page-publish-bar";
import { DangerZone, SettingsForm } from "./status-page-settings";
import { SubscribersSection } from "./status-page-subscribers";
import { useCanPublish } from "./use-can-publish";

export type StatusPageDetail = Awaited<ReturnType<typeof orpc.monitoring.statusPages.get.call>>;

export function StatusPageEditor({ pageId }: { pageId: StatusPageId }) {
  const detail = useQuery(orpc.monitoring.statusPages.get.queryOptions({ input: { id: pageId } }));
  if (detail.isPending) return <Skeleton className="h-64 w-full" />;
  if (detail.isError) {
    return (
      <Alert variant="destructive">
        <AlertDescription>This status page could not be loaded.</AlertDescription>
      </Alert>
    );
  }
  return <Loaded page={detail.data} />;
}

function Loaded({ page }: { page: StatusPageDetail }) {
  const { orgSlug } = useParams({ from: "/_app/$orgSlug" });
  const canPublish = useCanPublish();
  return (
    <div className="flex flex-col gap-8">
      <PublishBar page={page} orgSlug={orgSlug} canPublish={canPublish} />
      <SettingsForm key={page.version} page={page} />
      <ComponentsSection page={page} />
      <DomainsSection page={page} />
      {canPublish ? <SubscribersSection pageId={page.id} /> : null}
      <DangerZone page={page} orgSlug={orgSlug} />
    </div>
  );
}
