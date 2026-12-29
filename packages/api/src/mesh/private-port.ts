import type { servicePort } from "@otterdeploy/db/schema";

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
