import type { ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { useState } from "react";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useLoaderData, useRouteContext } from "@tanstack/react-router";
import { toast } from "sonner";

import { NetBirdNetwork } from "@/features/mesh/netbird-network";
import { SettingsRowReadOnly } from "@/features/resources/components/_shared/settings-card";
import { useCanManageWorkspace } from "@/features/team/data/use-team";
import { Button } from "@/shared/components/ui/button";
import { Switch } from "@/shared/components/ui/switch";
import { orpc, queryClient } from "@/shared/server/orpc";

import { ServiceExtraNetworksCard } from "./extra-networks-card";
import { NetBirdHostname, NetBirdPaths, type PathConfig } from "./netbird-paths";
import { PortPicker, portSelection } from "./netbird-port";
import { ServiceNetworkingCard } from "./networking-card";

type Access = Awaited<ReturnType<typeof orpc.mesh.serviceAccess.call>>;
interface Ref {
  projectId: ProjectId;
  resourceId: ResourceId;
}

export function ServiceAccessCards({ resource }: { resource: Ref }) {
  const input = { projectId: resource.projectId, resourceId: resource.resourceId };
  const query = useQuery({
    ...orpc.mesh.serviceAccess.queryOptions({ input }),
    refetchInterval: (q) =>
      q.state.data?.binding ? (q.state.data.binding.status === "active" ? 30000 : 5000) : false,
  });
  return (
    <>
      {!query.data?.binding && <ServiceNetworkingCard resource={resource} />}
      <ServiceExtraNetworksCard
        resource={resource}
        requiredNetwork={query.data?.binding ? query.data.network?.swarmNetwork : undefined}
      >
        {query.error && (
          <p className="p-3 text-xs" role="alert">
            Could not verify the NetBird network. Refresh to check the current status.
          </p>
        )}
        {query.data && <PrivateCard key={input.resourceId} input={input} access={query.data} />}
      </ServiceExtraNetworksCard>
    </>
  );
}

export function accessMessage(access: Access) {
  const binding = access.binding;
  if (!binding) return "Off";
  if (!binding.enabled) return "Withdrawal pending. Previous access may still work.";
  if (!access.connected) return "NetBird disconnected. Previous access may still work.";
  if (!access.attached)
    return "Swarm network missing. Check the NetBird route before relying on it.";
  return binding.status === "active"
    ? "Active in NetBird · Swarm attachment verified"
    : "Waiting for NetBird confirmation";
}

export function PrivateStatus({ access }: { access: Access }) {
  const { binding, connected } = access;
  if (!binding) return null;
  const confirmed = connected && access.attached && binding.enabled && binding.status === "active";
  const url = "https://" + binding.domain;
  return (
    <>
      {binding.lastError && (
        <p className="px-3 pb-2 text-xs" role="alert">
          {binding.lastError}
        </p>
      )}
      {binding.enabled && !confirmed && (
        <p className="px-3 pb-2 text-xs text-muted-foreground">
          Changes are retried automatically. Existing device access may persist until confirmed.
        </p>
      )}
      <SettingsRowReadOnly
        label={
          confirmed
            ? binding.publicRoutes.length
              ? "NetBird URL with public paths"
              : "Private URL"
            : "Requested URL"
        }
        value={url}
        href={confirmed ? url : undefined}
      />
    </>
  );
}

function usePrivateUpdate(input: Ref, access: Access, port: number | null, reset: () => void) {
  return useMutation({
    mutationFn: async (on: PathConfig | false) => {
      if (!on)
        return orpc.mesh.setServiceAccess.call({
          ...input,
          network: { provider: "netbird", enabled: false },
        });
      if (!access.network || !access.attached || !access.connected)
        throw new Error("Check the approved NetBird network first.");
      const { provider, swarmNetwork } = access.network;
      return !access.hasPorts && port
        ? orpc.mesh.importServicePort.call({
            ...input,
            network: { provider, swarmNetwork, ...on, targetPort: port },
          })
        : orpc.mesh.setServiceAccess.call({
            ...input,
            network: { provider, swarmNetwork, ...on, targetPort: port ?? undefined },
          });
    },
    onSuccess: async (data) => {
      queryClient.setQueryData(orpc.mesh.serviceAccess.queryKey({ input }), data);
      reset();
      await queryClient.invalidateQueries({ queryKey: orpc.mesh.privateOptions.key() });
    },
    onError: (error) => toast.error(error.message),
  });
}

function useAccessForm(input: Ref, access: Access) {
  const { organization } = useLoaderData({ from: "/_app/$orgSlug" });
  const { user } = useRouteContext({ from: "/_app" });
  const admin = useCanManageWorkspace(organization.id, user.id);
  const [choice, setChoice] = useState<string>();
  const [hostname, setHostname] = useState("");
  const { binding } = access;
  const selection = portSelection(access, choice, admin);
  const update = usePrivateUpdate(input, access, selection.port, () => {
    setChoice(undefined);
    setHostname("");
  });
  const enabled = !!binding?.enabled;
  const removing = binding?.enabled === false;
  const canEnable = selection.valid;
  const canUpdate = enabled && canEnable && (choice !== undefined || binding?.status === "error");
  return {
    admin,
    choice,
    setChoice,
    hostname,
    setHostname,
    selection,
    update,
    enabled,
    removing,
    canEnable,
    canUpdate,
  };
}

function PrivateCard({ input, access }: { input: Ref; access: Access }) {
  const {
    admin,
    choice,
    setChoice,
    hostname,
    setHostname,
    selection,
    update,
    enabled,
    removing,
    canEnable,
    canUpdate,
  } = useAccessForm(input, access);
  const { binding, network } = access;
  const attached = network && access.attached && !removing;
  return (
    <section aria-label="NetBird HTTPS" className="border-t border-border/40">
      <div className="grid gap-3 p-3 text-[12.5px]">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-medium">NetBird HTTPS</h3>
            <span className="text-muted-foreground" aria-live="polite">
              {accessMessage(access)}
            </span>
          </div>
          <Switch
            aria-label="NetBird HTTPS"
            checked={enabled}
            disabled={update.isPending || removing || (!enabled && !canEnable)}
            onCheckedChange={(on) => update.mutate(on ? { domain: hostname || undefined } : false)}
          />
        </div>
        <NetBirdNetwork policy={access} attached={access.attached} />
        {attached && (
          <PortPicker access={access} admin={admin} selection={selection} setChoice={setChoice} />
        )}
        {attached && !binding && (
          <NetBirdHostname suffix={network.proxyDomain} value={hostname} change={setHostname} />
        )}
        {update.error && (
          <p className="break-all" role="alert">
            {update.error.message}
          </p>
        )}
        {canUpdate && binding && (
          <Button
            variant="outline"
            size="sm"
            disabled={update.isPending}
            onClick={() =>
              update.mutate({ domain: binding.domain, publicRoutes: binding.publicRoutes })
            }
          >
            {choice === undefined ? "Retry now" : "Apply port"}
          </Button>
        )}
      </div>
      <PrivateStatus access={access} />
      <LivePaths access={access} update={update} canEnable={canEnable} choice={choice} />
    </section>
  );
}

function LivePaths({
  access,
  update,
  canEnable,
  choice,
}: {
  access: Access;
  update: ReturnType<typeof usePrivateUpdate>;
  canEnable: boolean;
  choice?: string;
}) {
  const { binding, network } = access;
  if (!binding?.enabled || !network) return null;
  return (
    <div className="p-3 text-[12.5px]">
      <NetBirdPaths
        key={JSON.stringify([binding.domain, binding.publicRoutes])}
        domain={binding.domain}
        publicRoutes={binding.publicRoutes}
        suffix={network.proxyDomain}
        disabled={update.isPending || !canEnable || choice !== undefined}
        onSave={(config) => update.mutate(config)}
      />
    </div>
  );
}
