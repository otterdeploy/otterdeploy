import type { ServiceManifest } from "@otterdeploy/api/manifest";
import type { ProjectId } from "@otterdeploy/shared/id";

import { useQuery } from "@tanstack/react-query";

import { NetBirdNetwork } from "@/features/mesh/netbird-network";
import { useStageManifestChange } from "@/features/projects/hooks/use-manifest-stage";
import { SettingsCard } from "@/features/resources/components/_shared/settings-card";
import { Switch } from "@/shared/components/ui/switch";
import { orpc } from "@/shared/server/orpc";

import { ManifestDomainsCard } from "./manifest-domains-card";
import { NetBirdPaths, type PathConfig } from "./netbird-paths";

interface Props {
  projectId: ProjectId;
  serviceName: string;
}

type Policy = Awaited<ReturnType<typeof orpc.mesh.networkPolicy.call>>;

function selectedNetwork(svc: ServiceManifest) {
  return svc.network?.enabled === false ? undefined : svc.network;
}

function httpTarget(svc: ServiceManifest) {
  const primary =
    svc.ports?.find((p) => p.primary) ?? (svc.ports?.length === 1 ? svc.ports[0] : undefined);
  return selectedNetwork(svc)?.targetPort ?? primary?.container;
}

export function privatePrerequisite(svc: ServiceManifest) {
  if (svc.domains?.length) return "Remove staged public domains first.";
  if (svc.source === "git" && svc.previews) return "Turn off public previews first.";
  if (!svc.ports?.length) return "Add an internal HTTP port first.";
  if (svc.ports.some((p) => p.protocol === "udp" || p.appProtocol === "tcp"))
    return "Remove published TCP and UDP ports first.";
  const target = selectedNetwork(svc)?.targetPort;
  if (target && !svc.ports.some((p) => p.container === target))
    return "Choose a declared HTTP port.";
  if (svc.ports.length > 1 && svc.ports.filter((p) => p.primary).length !== 1 && !target)
    return "Choose one primary HTTP port.";
  return null;
}

export function stagedNetwork(svc: ServiceManifest, policy?: Policy): ServiceManifest["network"] {
  if (
    !policy?.connected ||
    !policy.network ||
    policy.network.swarmNetwork !== policy.projectNetwork ||
    privatePrerequisite(svc)
  )
    return undefined;
  const { provider, swarmNetwork } = policy.network;
  return { provider, swarmNetwork };
}

function StagedDetails({ svc, policy }: { svc: ServiceManifest; policy: Policy }) {
  const selected = selectedNetwork(svc);
  const mismatch = selected && selected.swarmNetwork !== policy.network?.swarmNetwork;
  const reason = privatePrerequisite(svc);
  const targetPort = httpTarget(svc);
  return (
    <>
      <NetBirdNetwork policy={policy} />
      {mismatch && (
        <p role="alert">
          The staged network <code>{selected.swarmNetwork}</code> does not match the project
          setting. Turn off NetBird HTTPS and select it again after checking the project.
        </p>
      )}
      {policy.network && policy.network.swarmNetwork !== policy.projectNetwork && (
        <p>Deploy first, then attach the approved network in Settings → Networks.</p>
      )}
      {reason ? <p>{reason}</p> : targetPort && <p>HTTP target port · {targetPort}</p>}
    </>
  );
}

export function ManifestAccessCard({ projectId, serviceName }: Props) {
  const manifest = useQuery(orpc.project.manifest.get.queryOptions({ input: { id: projectId } }));
  const policy = useQuery(orpc.mesh.networkPolicy.queryOptions({ input: { projectId } }));
  const stage = useStageManifestChange(projectId);
  const svc = manifest.data?.manifest?.services[serviceName];
  if (!svc) return null;
  const selected = selectedNetwork(svc);
  const enabled = !!selected;
  const savePaths = (config: PathConfig) =>
    stage.mutate((draft) => {
      const current = draft.services[serviceName];
      const network = current && selectedNetwork(current);
      if (!current || !network) throw new Error("Enable NetBird HTTPS first.");
      const updated = { ...current, network: { ...network, ...config } };
      return { ...draft, services: { ...draft.services, [serviceName]: updated } };
    });
  const ready = !!stagedNetwork(svc, policy.data);
  const change = (checked: boolean) =>
    stage.mutate((draft) => {
      const current = draft.services[serviceName];
      if (!current) return draft;
      const network = checked
        ? stagedNetwork(current, policy.data)
        : ({ provider: "netbird", enabled: false } as const);
      if (!network) throw new Error("Check the NetBird network and HTTP port first.");
      const updated = { ...current, network };
      return { ...draft, services: { ...draft.services, [serviceName]: updated } };
    });
  return (
    <>
      <SettingsCard
        title="Networks"
        description="OtterDeploy checks the service's network when it deploys."
      >
        <div className="grid gap-3 p-3 text-[12.5px]">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-medium">NetBird HTTPS{enabled && " · Staged"}</h3>
            <Switch
              aria-label="NetBird HTTPS"
              checked={enabled}
              disabled={stage.isPending || (!enabled && !ready)}
              onCheckedChange={change}
            />
          </div>
          {policy.data && <StagedDetails svc={svc} policy={policy.data} />}
          {selected && policy.data?.network && (
            <NetBirdPaths
              staged
              key={JSON.stringify([serviceName, selected])}
              domain={selected.domain}
              publicRoutes={selected.publicRoutes}
              suffix={policy.data.network.proxyDomain}
              disabled={stage.isPending || !ready}
              onSave={savePaths}
            />
          )}
          {policy.isError && <p role="alert">Could not load the project's NetBird network.</p>}
        </div>
      </SettingsCard>
      {!enabled && <ManifestDomainsCard projectId={projectId} serviceName={serviceName} />}
    </>
  );
}
