/** The server's name, changed in place: the input and its Rename button of the
 *  environments list. */
import { useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import { serverCollection, type Server } from "@/features/servers/data/server";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { orpc } from "@/shared/server/orpc";

/** The one place a rename cannot reach is a manifest file outside this
 *  install, so that is what the notice is about. */
export function renamedNotice(projects: readonly string[]): string | undefined {
  if (projects.length === 0) return undefined;
  const where = projects.length === 1 ? "the manifest of" : "the manifests of";
  return (
    `Also changed in ${where} ${projects.join(", ")}. ` +
    "If you keep a manifest file in a repo, change the name there too."
  );
}

export function ServerRename({ server }: { server: Server }) {
  const [name, setName] = useState(server.name);
  const trimmed = name.trim();
  const dirty = trimmed.length > 0 && trimmed !== server.name;
  const rename = useMutation({
    ...orpc.server.rename.mutationOptions(),
    onSuccess: ({ server: updated, projects }) => {
      serverCollection.utils.writeUpdate(updated);
      toast.success(`Renamed to ${updated.name}`, { description: renamedNotice(projects) });
    },
    onError: (err) => toast.error(err.message || "Rename failed"),
  });
  const save = () => {
    if (dirty && !rename.isPending) rename.mutate({ id: server.id, name: trimmed });
  };
  return (
    <div className="flex items-center gap-2">
      <Input
        value={name}
        maxLength={100}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          if (e.key === "Escape") setName(server.name);
        }}
        className="h-8 w-48"
      />
      <Button size="sm" variant="secondary" disabled={!dirty || rename.isPending} onClick={save}>
        {rename.isPending ? "Saving…" : "Rename"}
      </Button>
    </div>
  );
}
