import { useState } from "react";

import { ID_PREFIX, zSlug } from "@otterdeploy/shared/id";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";

import { Button, buttonVariants } from "@/shared/components/ui/button";
import { NetBird } from "@/shared/components/ui/svgs/netbird";
import { orpc, queryClient } from "@/shared/server/orpc";

import { ProviderForm, type ProviderStatus } from "./provider-form";

export function WorkspaceNetwork({ admin, orgSlug }: { admin: boolean; orgSlug: string }) {
  const status = useQuery(orpc.mesh.status.queryOptions({ input: {} }));
  if (status.isPending) return <p role="status">Loading network provider…</p>;
  if (status.isError) return <p role="alert">Could not load the workspace network provider.</p>;
  const provider = status.data;
  if (provider.provider && provider.provider !== "netbird")
    return (
      <p role="alert">
        This workspace uses {provider.provider}. Only NetBird supports private HTTPS in OtterDeploy.
      </p>
    );
  return (
    <>
      <section className="space-y-4 rounded-lg border bg-card p-5 text-sm">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <NetBird className="size-8" aria-hidden="true" />
            <div>
              <div className="text-xs text-muted-foreground">Workspace provider</div>
              <h2 className="font-semibold">NetBird</h2>
            </div>
          </div>
          <span className="rounded-full border px-2.5 py-1 text-xs" role="status">
            {provider.connected
              ? "Connected"
              : provider.status === "error"
                ? "Verification failed"
                : "Disconnected"}
          </span>
        </div>
        <ProviderDetails status={provider} />
        {admin ? (
          <ProviderControls status={provider} />
        ) : (
          <p className="text-muted-foreground">A workspace admin manages this connection.</p>
        )}
      </section>
      {admin && provider.connected && <ProjectNetworks orgSlug={orgSlug} />}
    </>
  );
}

export function ProviderDetails({ status }: { status: ProviderStatus }) {
  if (!status.provider)
    return (
      <p className="text-muted-foreground">
        NetBird authenticates devices and checks their groups at the private HTTPS address.
        Connecting an account alone makes no applications reachable.
      </p>
    );
  return (
    <>
      <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 border-y py-4 text-[13px]">
        <dt className="text-muted-foreground">Hosting</dt>
        <dd>{status.selfHosted ? "Self-hosted" : "NetBird Cloud"}</dd>
        <dt className="text-muted-foreground">Management API</dt>
        <dd className="font-mono break-all">{status.managementUrl}</dd>
        <dt className="text-muted-foreground">NetBird account</dt>
        <dd className="font-mono break-all">{status.accountId ?? "Unverified"}</dd>
        <dt className="text-muted-foreground">Last verified</dt>
        <dd>{status.lastVerifiedAt?.toLocaleString() ?? "Never"}</dd>
      </dl>
      {status.status === "error" && (
        <p role="alert">
          Check the management address, account and token permissions, then verify again.
        </p>
      )}
      {status.strandedPrivateRoutes > 0 && (
        <p role="alert">
          {status.strandedPrivateRoutes} private routes need attention. Existing NetBird access may
          still work. Reconnect the original account to manage these routes.
        </p>
      )}
    </>
  );
}

function ProviderControls({ status }: { status: ProviderStatus }) {
  const [mode, setMode] = useState<"edit" | "disconnect" | "view">("view");
  const action = useMutation({
    retry: false,
    mutationFn: (kind: "verify" | "disconnect") =>
      kind === "verify" ? orpc.mesh.verify.call({}) : orpc.mesh.disconnect.call({}),
    onSuccess: (_, kind) => {
      setMode("view");
      toast.success(
        kind === "verify" ? "NetBird account verified" : "NetBird provider disconnected",
      );
    },
    onError: () =>
      toast.error("Could not update the provider. Check the connection and permissions."),
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.mesh.key() }),
  });
  const hasToken = status.status === "connected" || status.status === "error";
  if (!hasToken || mode === "edit")
    return <ProviderForm status={status} onClose={() => setMode("view")} canCancel={hasToken} />;
  if (mode === "disconnect")
    return (
      <div className="grid gap-3">
        <p role="alert">
          Disconnecting clears the workspace token. NetBird may continue serving existing routes,
          and OtterDeploy cannot update or remove them until you reconnect. To revoke access,
          withdraw each service first.
        </p>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="destructive"
            disabled={action.isPending}
            onClick={() => action.mutate("disconnect")}
          >
            Disconnect provider
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={action.isPending}
            onClick={() => setMode("view")}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={action.isPending}
        onClick={() => action.mutate("verify")}
      >
        {action.isPending ? "Verifying…" : "Verify connection"}
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={action.isPending}
        onClick={() => setMode("edit")}
      >
        Replace token
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={action.isPending}
        onClick={() => setMode("disconnect")}
      >
        Disconnect
      </Button>
    </div>
  );
}

function ProjectNetworks({ orgSlug }: { orgSlug: string }) {
  const projects = useQuery(orpc.project.list.queryOptions());
  const [selected, setSelected] = useState("");
  const project = projects.data?.find((p) => p.slug === selected);
  return (
    <section className="space-y-3 rounded-lg border bg-card p-5 text-sm">
      <h2 className="font-semibold">Project network</h2>
      <p className="text-muted-foreground">
        Choose the project that will use this account. Its Swarm overlay carries traffic from the
        NetBird proxy to the app.
      </p>
      {projects.isError ? (
        <p role="alert">Could not load projects.</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="Project"
            className="h-8 min-w-40 rounded-md border bg-background px-2 text-[13px]"
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
          >
            <option value="">
              {projects.isPending
                ? "Loading projects…"
                : projects.data.length
                  ? "Select a project"
                  : "Create a project first"}
            </option>
            {projects.data?.map((p) => (
              <option key={p.id} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
          {project && (
            <Link
              className={buttonVariants({ size: "sm", variant: "outline" })}
              to="/$orgSlug/projects/$projectSlug/settings"
              params={{ orgSlug, projectSlug: zSlug(ID_PREFIX.project).parse(project.slug) }}
              hash="netbird-network"
            >
              Configure network
            </Link>
          )}
        </div>
      )}
    </section>
  );
}
