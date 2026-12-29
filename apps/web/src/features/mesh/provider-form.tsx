import { useId, useRef, useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { orpc, queryClient } from "@/shared/server/orpc";

export type ProviderStatus = Awaited<ReturnType<typeof orpc.mesh.status.call>>;
const hosted = "https://api.netbird.io";

export function providerOrigin(selfHosted: boolean, value: string) {
  if (!selfHosted) return hosted;
  const raw = value.trim();
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !/^\/(api\/?)?$/.test(url.pathname)
  )
    return null;
  return url.origin;
}

export function ProviderForm({
  status,
  onClose,
  canCancel,
}: {
  status: ProviderStatus;
  onClose: () => void;
  canCancel: boolean;
}) {
  const tokenInput = useRef<HTMLInputElement>(null);
  const id = useId();
  const [selfHosted, setSelfHosted] = useState(status.selfHosted);
  const [address, setAddress] = useState(status.selfHosted ? (status.managementUrl ?? "") : "");
  const managementUrl = providerOrigin(selfHosted, address);
  const connect = useMutation({
    gcTime: 0,
    retry: false,
    // Read the token once, without putting the form or credential in mutation variables.
    mutationFn: async () => {
      const field = tokenInput.current;
      const token = field?.value.trim();
      if (field) field.value = "";
      if (!managementUrl || !token) throw new Error("Missing provider credentials.");
      return orpc.mesh.connect.call({
        provider: "netbird",
        managementUrl,
        apiToken: token,
        dnsLabel: status.dnsLabel ?? "od",
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.mesh.key() });
      onClose();
      toast.success("NetBird connected to this workspace");
    },
  });
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        connect.mutate();
      }}
    >
      <fieldset className="space-y-2" disabled={canCancel || connect.isPending}>
        <legend className="text-[13px] font-medium">NetBird hosting</legend>
        <div className="flex flex-wrap gap-5">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="hosting"
              checked={!selfHosted}
              onChange={() => setSelfHosted(false)}
            />
            NetBird Cloud
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="hosting"
              checked={selfHosted}
              onChange={() => setSelfHosted(true)}
            />
            Self-hosted
          </label>
        </div>
        {selfHosted ? (
          <label className="grid gap-1.5 text-[13px]">
            Management API URL
            <Input
              type="url"
              required
              placeholder="https://netbird.example.com"
              autoComplete="off"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
            {!!address && !managementUrl && (
              <span role="alert">
                Use the HTTPS management origin without credentials or a query string.
              </span>
            )}
          </label>
        ) : (
          <p className="text-xs text-muted-foreground">{hosted}</p>
        )}
      </fieldset>
      <label htmlFor={id} className="grid gap-1.5 text-[13px]">
        Personal access token
        <Input
          id={id}
          ref={tokenInput}
          type="password"
          name="token"
          autoComplete="new-password"
          required
          disabled={connect.isPending}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        Use a dedicated NetBird admin with Reverse Proxy permissions. OtterDeploy verifies the
        account, creates the otterdeploy-nodes group if needed and encrypts the token. Keep the
        proxy registration token on the proxy.
      </p>
      {canCancel && (
        <p className="text-xs text-muted-foreground">
          A replacement token must belong to this NetBird account. To change accounts, withdraw all
          routes and disconnect first.
        </p>
      )}
      {connect.isError && (
        <p role="alert">
          Could not confirm the connection. Check the original account, management URL and token
          permissions, then refresh the status.
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button size="sm" type="submit" disabled={!managementUrl || connect.isPending}>
          {connect.isPending
            ? "Verifying…"
            : canCancel
              ? "Verify and replace token"
              : "Connect NetBird"}
        </Button>
        {canCancel && (
          <Button
            size="sm"
            variant="outline"
            type="button"
            onClick={onClose}
            disabled={connect.isPending}
          >
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
