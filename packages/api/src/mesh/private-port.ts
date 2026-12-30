import type { servicePort } from "@otterdeploy/db/schema";

import type { readEndpoint } from "./private-bindings";
import type { Binding } from "./private-project";

import { PrivateAccessError } from "./netbird-services";
type Port = Pick<
  typeof servicePort.$inferSelect,
  "containerPort" | "protocol" | "appProtocol" | "isPrimary"
>;

export function chooseHttpPort(ports: Port[], requested: number | null, allowImport = false) {
  const http = ports.filter((p) => p.protocol === "tcp" && p.appProtocol === "http");
  if (requested !== null) {
    if (
      http.some((p) => p.containerPort === requested) ||
      (!ports.length &&
        allowImport &&
        Number.isInteger(requested) &&
        requested >= 1 &&
        requested <= 65535)
    )
      return requested;
    throw new PrivateAccessError(
      "Choose a declared HTTP port. An administrator can import a verified port for a service with no ports.",
    );
  }
  const primary = http.filter((p) => p.isPrimary);
  const port = http.length === 1 ? http[0] : primary.length === 1 ? primary[0] : null;
  if (!port) throw new PrivateAccessError("Select one HTTP port or declare a primary HTTP port.");
  return port.containerPort;
}

export function validateSelection(
  endpoint: Awaited<ReturnType<typeof readEndpoint>>,
  child: string | undefined,
  existing: Binding | undefined,
  requestedPort: number | null,
  allowImport: boolean,
) {
  if (!endpoint && !child) throw new PrivateAccessError("Service not found.");
  if (existing?.resourceId && endpoint?.resourceId !== existing.resourceId)
    throw new PrivateAccessError("The original service has changed.");
  // Only the admin import path can introduce a port absent from metadata.
  if (endpoint)
    chooseHttpPort(
      endpoint.ports,
      requestedPort,
      allowImport || (existing?.imported && existing.requestedPort === requestedPort),
    );
  return !!endpoint && !endpoint.ports.length && requestedPort !== null;
}
