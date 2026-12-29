import { createFileRoute, useLoaderData, useRouteContext } from "@tanstack/react-router";

import { WorkspaceNetwork } from "@/features/mesh/workspace-network";
import { useCanManageWorkspace } from "@/features/team/data/use-team";
import { Page, PageHeader } from "@/shared/components/page";

export const Route = createFileRoute("/_app/$orgSlug/_settings/workspace/private-networking")({
  staticData: { crumb: "Private networking" },
  component: PrivateNetworkingRoute,
});

function PrivateNetworkingRoute() {
  const { organization } = useLoaderData({ from: "/_app/$orgSlug" });
  const { user } = useRouteContext({ from: "/_app" });
  const admin = useCanManageWorkspace(organization.id, user.id);
  return (
    <Page width="narrow">
      <PageHeader
        title="Private networking"
        description={
          <>
            Connect a provider once for <strong>{organization.name}</strong>. Each project chooses
            its own proxy, device groups and Swarm network.
          </>
        }
      />
      <WorkspaceNetwork key={organization.id} admin={admin} orgSlug={organization.slug} />
    </Page>
  );
}
