import { useId, useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/shared/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/shared/components/ui/dialog";
import { Input } from "@/shared/components/ui/input";
import { orpc, queryClient } from "@/shared/server/orpc";

export function overlayRequest(name: string) {
  return { name: name.trim(), driver: "overlay" as const, attachable: true, encrypted: true };
}

export function CreateSwarmOverlay({
  disabled,
  onCreated,
}: {
  disabled: boolean;
  onCreated: (name: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const create = useMutation({
    ...orpc.docker.networks.create.mutationOptions(),
    retry: false,
    onSuccess: async (created) => {
      setOpen(false);
      setName("");
      onCreated(created.name);
      toast.success(created.warning ?? "Overlay created. Save networks to attach the service.");
      await queryClient.invalidateQueries({ queryKey: orpc.docker.networks.list.key() });
    },
    onError: (err) => toast.error(err.message),
  });
  const valid =
    /^[a-z0-9][a-z0-9_-]{0,62}$/.test(name.trim()) && !name.trim().startsWith("otterdeploy-");
  return (
    <>
      <Button
        size="sm"
        type="button"
        className="h-7 text-xs"
        variant="outline"
        disabled={disabled || create.isPending}
        onClick={() => setOpen(true)}
      >
        Create overlay
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!create.isPending) setOpen(next);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Create Swarm overlay</DialogTitle>
          </DialogHeader>
          <form
            className="grid gap-4 text-[13px]"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid && !create.isPending) create.mutate(overlayRequest(name));
            }}
          >
            <label htmlFor={id} className="grid gap-1">
              Network name
              <Input
                id={id}
                required
                placeholder="tools-netbird"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={create.isPending}
                aria-invalid={!!name && !valid}
              />
            </label>
            {name && !valid && (
              <p role="alert">
                Use up to 63 lowercase letters, digits, hyphens or underscores. Start with a letter
                or digit. The prefix otterdeploy- is reserved.
              </p>
            )}
            <p className="text-muted-foreground">
              Creates an attachable Docker network with encrypted traffic between Swarm nodes. Save
              networks to attach this service, then attach the NetBird proxy separately. Creation
              alone grants no device access.
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setOpen(false)}
                disabled={create.isPending}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!valid || create.isPending}>
                {create.isPending ? "Creating…" : "Create overlay"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
