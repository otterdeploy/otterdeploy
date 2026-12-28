/**
 * Settings tab: everything an operator can change about a registered server
 * today, and the facts they cannot. Scheduling and cluster role are swarm
 * procedures and are not shown on plain Docker, where they could only explain
 * that they do not apply; the firewall re-apply and removal work on every
 * runtime. Thresholds and reporting cadence have no write procedure yet and
 * are not offered as editable.
 */
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import type { Server } from "@/features/servers/data/server";
import type { SwarmNode, SwarmNodesView } from "@/features/servers/data/swarm";

import { serverCollection } from "@/features/servers/data/server";
import { isControlPlaneRow } from "@/features/servers/detail/server-state";
import { timeAgoOrNull } from "@/features/ssh-keys/data/ssh-keys";
import { SettingsRow, SettingsSection } from "@/shared/components/settings-section";
import { Badge } from "@/shared/components/ui/badge";
import { Button } from "@/shared/components/ui/button";
import { orpc } from "@/shared/server/orpc";

import { machineRegistration } from "./server-detail-overview-parts";
import { KeyValueList } from "./server-detail-parts";
import { ServerRename } from "./server-rename";
import { AvailabilitySelect } from "./servers-row";
import { ServerDeleteButton } from "./servers-row-delete";
import { RemoveFromSwarmAction, RoleChangeAction } from "../../-components/servers-swarm-actions";

const FIREWALL_TONE: Record<Server["firewallStatus"], string> = {
  applied: "border-success/30 bg-success/10 text-success",
  failed: "border-destructive/30 bg-destructive/10 text-destructive",
  unsupported: "text-muted-foreground",
  unknown: "text-muted-foreground",
};

function FirewallControl({ server }: { server: Server }) {
  const reapply = useMutation({
    ...orpc.server.reapplyFirewall.mutationOptions(),
    onSuccess: (updated) => {
      serverCollection.utils.writeUpdate(updated);
      toast.success(`Re-applying the firewall on ${server.name}…`, {
        description: "The status here updates when it finishes.",
      });
    },
    onError: (err) => toast.error(err.message || "Couldn't re-apply the firewall"),
  });
  return (
    <div className="flex items-center gap-2">
      <Badge variant="outline" className={`h-5 px-2 text-xs ${FIREWALL_TONE[server.firewallStatus]}`}>
        {server.firewallStatus}
      </Badge>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7"
        disabled={reapply.isPending}
        onClick={() => reapply.mutate({ id: server.id })}
      >
        {reapply.isPending ? "Starting…" : "Re-apply"}
      </Button>
    </div>
  );
}

/** What the last run left behind. The bouncer is separate from the managed
 *  rules, so it is named even where those were not applied. */
function firewallSummary(server: Server): string {
  const appliedAgo = timeAgoOrNull(server.firewallAppliedAt);
  return [
    server.firewallError && `${server.firewallError.replace(/\.$/, "")}.`,
    server.firewallBouncerActive ? "CrowdSec bouncer active." : "Bouncer not active.",
    appliedAgo && `Applied ${appliedAgo}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

function ClusterRole({
  server,
  node,
  swarmView,
  onRemoved,
}: {
  server: Server;
  node: SwarmNode | null;
  swarmView: SwarmNodesView;
  onRemoved: () => void;
}) {
  if (!node) {
    return (
      <p className="text-[12.5px] text-muted-foreground">
        No swarm node matches this server&apos;s hostname. It may not have joined yet.
      </p>
    );
  }
  const managerCount = swarmView.nodes.filter((n) => n.role === "manager").length;
  return (
    <div className="flex flex-col gap-3">
      <SettingsRow
        title={node.role === "manager" ? "Manager" : "Worker"}
        description={
          node.role === "manager"
            ? `Participates in Raft consensus and can schedule services.${node.leader ? " Current leader." : ""}`
            : "Runs tasks only. Promote it to join the Raft manager set."
        }
        control={<RoleChangeAction node={node} managerCount={managerCount} variant="outline" />}
      />
      <RemoveFromSwarmAction server={server} node={node} onRemoved={onRemoved} />
    </div>
  );
}

/** Availability and cluster role: swarm procedures, shown on Swarm only.
 *  On plain Docker there is no scheduler and no cluster to have a role in. */
function SwarmSections({
  server,
  node,
  swarmView,
  onRemoved,
}: {
  server: Server;
  node: SwarmNode | null;
  swarmView: SwarmNodesView;
  onRemoved: () => void;
}) {
  return (
    <>
      <SettingsSection
        title="Scheduling"
        description="Whether swarm may place new tasks here. Drain moves existing tasks off; pause only stops new ones."
      >
        <SettingsRow
          title="Availability"
          description="Applied to the swarm node immediately."
          control={<AvailabilitySelect server={server} className="h-8 w-[140px]" />}
        />
      </SettingsSection>

      <SettingsSection title="Cluster role" description="Manager or worker in the swarm, and leaving it.">
        <div className="px-4 py-3">
          <ClusterRole server={server} node={node} swarmView={swarmView} onRemoved={onRemoved} />
        </div>
      </SettingsSection>
    </>
  );
}

export function ServerSettingsTab({
  server,
  node,
  swarmView,
  onRemoved,
}: {
  server: Server;
  node: SwarmNode | null;
  swarmView: SwarmNodesView | null;
  onRemoved: () => void;
}) {
  const local = isControlPlaneRow(server);
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <SettingsSection title="General">
        <SettingsRow
          title="Name"
          description="Nothing moves or restarts. Stored manifests that name this server change with it."
          control={<ServerRename key={server.id} server={server} />}
        />
      </SettingsSection>

      {swarmView?.swarm ? (
        <SwarmSections server={server} node={node} swarmView={swarmView} onRemoved={onRemoved} />
      ) : null}

      <SettingsSection
        title="Firewall"
        description="The host firewall otterdeploy manages on this machine (nftables + CrowdSec bouncer)."
      >
        <SettingsRow
          title="Managed rules"
          description={firewallSummary(server)}
          control={<FirewallControl server={server} />}
        />
      </SettingsSection>

      <SettingsSection title="Machine" description="How this server was registered. Facts the host reports live on Overview.">
        <KeyValueList className="py-1" items={machineRegistration(server)} />
      </SettingsSection>

      <SettingsSection
        title="Remove"
        description="Un-register this host from the organization. The machine is left running; nothing is uninstalled."
        className="ring-destructive/30"
      >
        <SettingsRow
          title={local ? "This is the control plane" : `Remove ${server.name}`}
          description={
            local
              ? "The row that represents this install cannot be removed."
              : "Drain it first if anything still runs here. You can add it back at any time."
          }
          control={local ? null : <ServerDeleteButton server={server} />}
        />
      </SettingsSection>
    </div>
  );
}
