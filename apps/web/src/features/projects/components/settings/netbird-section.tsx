import { useState } from "react";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useLoaderData, useRouteContext } from "@tanstack/react-router";
import { toast } from "sonner";

import { ReadOnlyProjectNetwork } from "@/features/mesh/netbird-network";
import { useCanManageWorkspace } from "@/features/team/data/use-team";
import { Button } from "@/shared/components/ui/button";
import { orpc, queryClient } from "@/shared/server/orpc";

type Options = Awaited<ReturnType<typeof orpc.mesh.privateOptions.call>>;

export function NetBirdSection({ projectId }: { projectId: string }) {
  const { organization } = useLoaderData({ from: "/_app/$orgSlug" });
  const { user } = useRouteContext({ from: "/_app" });
  const admin = useCanManageWorkspace(organization.id, user.id);
  return (
    <section
      id="netbird-network"
      className="scroll-mt-6 space-y-4 rounded-md border bg-card p-5 text-[12.5px]"
    >
      <header>
        <h2 className="text-[14px] font-semibold">NetBird network</h2>
        {admin && (
          <p className="text-muted-foreground">
            Choose who can open this project's NetBird HTTPS addresses and how the private proxy
            reaches the app.
          </p>
        )}
      </header>
      {admin ? (
        <NetBirdSetup projectId={projectId} orgSlug={organization.slug} />
      ) : (
        <ReadOnlyProjectNetwork projectId={projectId} />
      )}
    </section>
  );
}

function NetBirdSetup({ projectId, orgSlug }: { projectId: string; orgSlug: string }) {
  const mesh = useQuery(orpc.mesh.status.queryOptions({ input: {} }));
  const options = useQuery({
    ...orpc.mesh.privateOptions.queryOptions({ input: { projectId } }),
    enabled: mesh.data?.connected === true && mesh.data.provider === "netbird",
    retry: false,
  });
  if (mesh.isPending) return <p>Loading workspace provider…</p>;
  if (mesh.error) return <p role="alert">Could not load the workspace provider.</p>;
  const connected = mesh.data.connected && mesh.data.provider === "netbird";
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
        <div className="min-w-0">
          <div className="font-medium">Workspace provider</div>
          {connected ? (
            <div className="break-all text-muted-foreground">
              NetBird · {mesh.data.managementUrl} · Account {mesh.data.accountId}
            </div>
          ) : (
            <p className="text-muted-foreground">
              Connect NetBird in Workspace settings to load proxies and device groups.
            </p>
          )}
        </div>
        <Link
          to="/$orgSlug/workspace/private-networking"
          params={{ orgSlug }}
          className="underline underline-offset-4"
        >
          {connected ? "Manage provider" : "Connect provider"}
        </Link>
      </div>
      {connected && (
        <>
          {options.error ? (
            <p role="alert">{options.error.message}</p>
          ) : options.data ? (
            <ProfileForm
              key={JSON.stringify([options.data.connection, options.data.profile])}
              projectId={projectId}
              options={options.data}
            />
          ) : (
            <p>Discovering private clusters and groups…</p>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void options.refetch()}
            disabled={options.isFetching}
          >
            Refresh NetBird settings
          </Button>
        </>
      )}
    </>
  );
}

function ProfileForm({ projectId, options }: { projectId: string; options: Options }) {
  const { profile, clusters, networks, groups, bindings } = options;
  const [clusterId, setCluster] = useState(profile?.clusterId ?? "");
  const [network, setNetwork] = useState(profile?.network ?? "");
  const [groupIds, setGroups] = useState(profile?.groupIds ?? []);
  const save = useMutation({
    ...orpc.mesh.configurePrivate.mutationOptions(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.mesh.key() });
      toast.success("NetBird network saved. Changes are queued.");
    },
    onError: (error) => toast.error(error.message),
  });
  const locked = bindings.length > 0;
  return (
    <div className="grid gap-3">
      {options.profileMismatch && (
        <p role="alert">
          The saved network belongs to another NetBird account. Review the new account's proxy and
          group choices before saving.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1">
          Private NetBird proxy cluster
          <select
            className="h-8 rounded-md border bg-background px-2"
            value={clusterId}
            disabled={locked}
            onChange={(event) => setCluster(event.target.value)}
          >
            <option value="">Select a cluster</option>
            {clusters.map((c) => (
              <option key={c.id} value={c.id}>
                *.{c.address}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1">
          Approved Swarm network
          <select
            className="h-8 rounded-md border bg-background px-2"
            value={network}
            disabled={locked}
            onChange={(event) => setNetwork(event.target.value)}
          >
            <option value="">Select a network</option>
            {networks.map((n) => (
              <option key={n} value={n}>
                {n}
                {n === options.projectNetwork ? " · Project default" : ""}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="text-muted-foreground">
        Swarm creates <code>{options.projectNetwork}</code> when the project deploys. For a
        dedicated overlay, an installation admin can create and attach it under
        <strong> Service → Settings → Networks</strong>. Save the service networks, then refresh
        here. Attach every proxy replica to the selected overlay and install the matching wildcard
        certificate.
      </p>
      {!clusters.length && (
        <p role="status">
          No online private clusters found. Connect a private proxy, then refresh.
        </p>
      )}
      <fieldset className="grid gap-2">
        <legend className="mb-1 font-medium">Allowed NetBird device groups</legend>
        {!groups.length && <p>Create a specific group in NetBird. The All group is excluded.</p>}
        {groups.map((g) => (
          <label key={g.id} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={groupIds.includes(g.id)}
              onChange={(event) =>
                setGroups(
                  event.target.checked ? [...groupIds, g.id] : groupIds.filter((id) => id !== g.id),
                )
              }
            />
            {g.name} <span className="text-muted-foreground">({g.peerCount} peers)</span>
          </label>
        ))}
      </fieldset>
      {profile && (
        <div className="grid gap-1">
          <span className="font-medium">Saved service manifest setting</span>
          <code className="overflow-auto rounded-md border bg-muted/40 p-2 text-xs">
            {JSON.stringify({
              network: { provider: options.connection.provider, swarmNetwork: profile.network },
            })}
          </code>
          <p className="text-muted-foreground">
            Enable NetBird HTTPS in the service's Networks panel or add this setting to the service.
            Add <code>targetPort</code> inside <code>network</code> to select a specific HTTP port.
          </p>
        </div>
      )}
      {locked && (
        <p className="text-muted-foreground">
          Group changes affect every private service below. Previous access may persist until
          NetBird confirms the change. Remove all bindings before moving networks or clusters.
        </p>
      )}
      {bindings.map((binding) => (
        <div key={binding.domain} className="border-t pt-2 break-all">
          {binding.domain} · {binding.status}
          {binding.lastError && <p>{binding.lastError}</p>}
        </div>
      ))}
      <Button
        size="sm"
        className="justify-self-start"
        disabled={
          !networks.includes(network) ||
          !clusters.some((c) => c.id === clusterId) ||
          !groups.some((g) => groupIds.includes(g.id)) ||
          save.isPending
        }
        onClick={() =>
          save.mutate({
            projectId,
            connection: options.connection,
            clusterId,
            network,
            groupIds: groups.filter((g) => groupIds.includes(g.id)).map((g) => g.id),
          })
        }
      >
        Save NetBird network
      </Button>
    </div>
  );
}
