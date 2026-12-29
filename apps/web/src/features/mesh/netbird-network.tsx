import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";

import { orpc } from "@/shared/server/orpc";

type Policy = Awaited<ReturnType<typeof orpc.mesh.networkPolicy.call>>;

export function NetBirdNetwork({
  policy,
  attached,
  projectView = false,
}: {
  policy: Policy;
  attached?: boolean;
  projectView?: boolean;
}) {
  const { network, connected } = policy;
  const groups = useQuery({
    ...orpc.mesh.listGroups.queryOptions({ input: {} }),
    enabled: connected && !!network,
    staleTime: 60_000,
    retry: false,
  });
  if (!network)
    return (
      <div className="grid gap-1">
        <p>
          {connected
            ? "The workspace provider is connected. A workspace admin can now choose this project's proxy, groups and Swarm network."
            : "A workspace admin must connect a NetBird account and define this project's network."}
        </p>
        <NetworkSetupLinks projectView={projectView} />
      </div>
    );
  const names = network.groupIds.map(
    (id) => (connected && groups.data?.find((g) => g.id === id)?.name) || id,
  );
  return (
    <>
      <p className="text-muted-foreground">
        Only devices connected to NetBird in an allowed group can open a service’s NetBird HTTPS
        address. The proxy forwards requests over the Swarm network to the container's HTTP port.
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Allowed groups</dt>
        <dd className="break-all">{names.join(", ")}</dd>
        <dt className="text-muted-foreground">NetBird proxy</dt>
        <dd className="font-mono break-all">*.{network.proxyDomain}</dd>
        <dt className="text-muted-foreground">Swarm network</dt>
        <dd className="break-all">
          <code>{network.swarmNetwork}</code>
          {attached !== undefined && (attached ? " · Configured" : " · Not attached")}
        </dd>
      </dl>
      <NetworkSetupLinks projectView={projectView} />
      {!connected && (
        <p role="alert">Reconnect the approved NetBird account in Workspace settings.</p>
      )}
      {attached === false && (
        <p role="alert">
          An installation admin must attach this service to <code>{network.swarmNetwork}</code> and
          redeploy before NetBird can use it.
        </p>
      )}
    </>
  );
}

function NetworkSetupLinks({ projectView }: { projectView: boolean }) {
  const { orgSlug, projectSlug } = useParams({ strict: false });
  if (!orgSlug) return null;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      <Link
        className="underline underline-offset-4"
        to="/$orgSlug/workspace/private-networking"
        params={{ orgSlug }}
      >
        Workspace provider
      </Link>
      {!projectView && projectSlug && (
        <Link
          className="underline underline-offset-4"
          to="/$orgSlug/projects/$projectSlug/settings"
          params={{ orgSlug, projectSlug }}
          hash="netbird-network"
        >
          Project network
        </Link>
      )}
    </div>
  );
}

export function ReadOnlyProjectNetwork({ projectId }: { projectId: string }) {
  const policy = useQuery(orpc.mesh.networkPolicy.queryOptions({ input: { projectId } }));
  if (policy.isPending) return <p>Loading project network…</p>;
  if (policy.error) return <p role="alert">Could not load the project network.</p>;
  return (
    <div className="grid gap-3">
      <NetBirdNetwork policy={policy.data} projectView />
    </div>
  );
}
