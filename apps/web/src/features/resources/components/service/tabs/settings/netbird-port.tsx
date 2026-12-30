import { useId } from "react";

import type { orpc } from "@/shared/server/orpc";

import { Input } from "@/shared/components/ui/input";
type Access = Awaited<ReturnType<typeof orpc.mesh.serviceAccess.call>>;

function usableNetwork(access: Access) {
  return !!access.network && access.connected && access.attached;
}

export function portSelection(access: Access, choice: string | undefined, admin: boolean) {
  const { ports, binding, hasPorts } = access;
  const value = choice ?? String(binding?.requestedPort ?? "");
  const port = value ? Number(value) : null;
  const primary = ports.filter((p) => p.primary);
  const automatic = ports.length === 1 ? ports[0] : primary.length === 1 ? primary[0] : undefined;
  const valid = hasPorts
    ? port === null
      ? !!automatic
      : ports.some((p) => p.port === port)
    : admin && !!port && Number.isInteger(port) && port > 0 && port <= 65535;
  return {
    value,
    port,
    automatic,
    valid: usableNetwork(access) && valid,
  };
}

export function PortPicker({
  access,
  admin,
  selection,
  setChoice,
}: {
  access: Access;
  admin: boolean;
  selection: ReturnType<typeof portSelection>;
  setChoice: (value: string) => void;
}) {
  const id = useId();
  if (!access.hasPorts) {
    if (!admin) return <p>Ask an admin to import the verified HTTP port.</p>;
    return (
      <label htmlFor={id} className="grid gap-1">
        Verified HTTP target port
        <Input
          id={id}
          type="number"
          min={1}
          max={65535}
          value={selection.value}
          placeholder="Enter a verified port"
          onChange={(event) => setChoice(event.target.value)}
        />
      </label>
    );
  }
  if (!access.ports.length) return <p>Declare an internal HTTP port first.</p>;
  return (
    <label className="flex items-center justify-between gap-2">
      HTTP target port
      <select
        className="h-8 rounded-md border bg-background px-2"
        value={selection.value}
        onChange={(event) => setChoice(event.target.value)}
      >
        <option value="">
          {selection.automatic ? "Automatic · " + selection.automatic.port : "Choose a port"}
        </option>
        {access.ports.map((p) => (
          <option key={p.port} value={p.port}>
            {p.port}
          </option>
        ))}
      </select>
    </label>
  );
}
