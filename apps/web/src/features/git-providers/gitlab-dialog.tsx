/**
 * Connect a GitLab with a project or group access token, or replace the token
 * of a connection. Unlike GitHub there is no round-trip: the server checks the
 * address and the token and answers here, and says what is wrong with them.
 */

import { useId, useRef, useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { toast } from "sonner";

import { SvglLogo } from "@/shared/components/brand/svgl-logo";
import { Button } from "@/shared/components/ui/button";
import { Checkbox } from "@/shared/components/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/shared/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/shared/components/ui/field";
import { Input } from "@/shared/components/ui/input";
import { orpc, queryClient } from "@/shared/server/orpc";

import { PROVIDER_SEARCH } from "./shared";

/** What the dialog was opened for. */
export interface GitlabTarget {
  /** Set once a GitLab is connected: its address is settled then. */
  host?: string;
  /** Replace this connection's token instead of adding a connection. */
  replace?: { installationId: string; accountLogin: string };
}

export function GitlabDialog({
  target,
  onClose,
}: {
  target: GitlabTarget | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SvglLogo search={PROVIDER_SEARCH.gitlab} fallback="GitLab" size={16} />
            {target?.replace ? "Replace access token" : "Connect GitLab"}
          </DialogTitle>
        </DialogHeader>
        {target ? <GitlabForm target={target} onDone={onClose} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function GitlabForm({ target, onDone }: { target: GitlabTarget; onDone: () => void }) {
  const ids = { address: useId(), token: useId(), network: useId() };
  const tokenInput = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState(target.host ? `https://${target.host}` : "");
  const [privateNetwork, setPrivateNetwork] = useState(false);
  const isInstallAdmin = useRouteContext({ from: "/_app", select: (c) => c.isInstallAdmin });

  const connect = useMutation({
    gcTime: 0,
    retry: false,
    // The token is read once, here, and never becomes a mutation variable.
    mutationFn: () =>
      orpc.git.connectGitlab.call({
        baseUrl: address,
        token: tokenInput.current?.value ?? "",
        allowPrivateAddress: privateNetwork,
        installationId: target.replace?.installationId,
      }),
    onSuccess: async ({ repoCount, accountLogin }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.git.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.git.listRepos.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.git.getProvider.key() }),
      ]);
      onDone();
      toast.success(`Connected ${accountLogin} (${repoCount} repos)`);
    },
  });

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        connect.mutate();
      }}
    >
      <Field>
        <FieldLabel htmlFor={ids.address} className="text-[12px]">
          GitLab address
        </FieldLabel>
        <Input
          id={ids.address}
          type="url"
          required
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="https://git.example.com"
          autoComplete="off"
          className="font-mono text-[13px]"
          disabled={connect.isPending || target.host !== undefined}
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={ids.token} className="text-[12px]">
          {target.replace
            ? `New access token for ${target.replace.accountLogin}`
            : "Project or group access token"}
        </FieldLabel>
        <Input
          id={ids.token}
          ref={tokenInput}
          type="password"
          required
          autoComplete="new-password"
          className="font-mono text-[13px]"
          disabled={connect.isPending}
        />
        <p className="text-[11.5px] text-muted-foreground">
          Role Reporter, scopes <span className="font-mono">read_api</span> and{" "}
          <span className="font-mono">read_repository</span>.
        </p>
      </Field>

      {isInstallAdmin && target.host === undefined ? (
        <label htmlFor={ids.network} className="flex items-center gap-2 text-[12.5px]">
          <Checkbox
            id={ids.network}
            checked={privateNetwork}
            onCheckedChange={(checked) => setPrivateNetwork(checked)}
            disabled={connect.isPending}
          />
          This GitLab is on a private network (LAN or VPN)
        </label>
      ) : null}

      {connect.isError ? <FieldError>{connect.error.message}</FieldError> : null}

      <Button type="submit" size="lg" disabled={!address.trim() || connect.isPending}>
        {connect.isPending ? "Checking…" : target.replace ? "Replace token" : "Connect"}
      </Button>
    </form>
  );
}
