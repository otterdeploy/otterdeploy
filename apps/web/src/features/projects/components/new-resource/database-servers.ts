/**
 * The server choices the database wizard offers. Pure, so what the picker
 * shows, what Review says and what gets staged come from one place.
 */

/** The machine otterdeploy runs on: the bootstrap server row's address. */
const CONTROL_PLANE_HOST = "127.0.0.1";

export interface DatabaseServerOption {
  /** Server name, which is what the manifest carries. */
  value: string;
  label: string;
  /** Where the create puts a database when nobody picks. */
  isDefault: boolean;
}

/**
 * Servers that can run a database, or none when there is no choice to make.
 * A build server exists to build, and one still being set up is not in the
 * cluster yet. A control plane that takes no workloads is left out with the
 * other unavailable ones, and then nothing is preselected.
 */
export function databaseServerOptions(
  servers: readonly {
    name: string;
    host: string;
    buildServer: boolean;
    availability: string;
    provisionStatus: string;
  }[],
): DatabaseServerOption[] {
  const usable = servers.filter(
    (s) => !s.buildServer && s.availability === "active" && s.provisionStatus === "ready",
  );
  if (usable.length < 2) return [];
  return usable.map((s) => {
    const isDefault = s.host === CONTROL_PLANE_HOST;
    return { value: s.name, label: isDefault ? `${s.name} (default)` : s.name, isDefault };
  });
}

/** The option in effect: the one picked, else the default. Undefined when
 *  there is no default and nothing was picked yet. */
export function selectedDatabaseServer(
  options: readonly DatabaseServerOption[],
  picked: string | null,
): DatabaseServerOption | undefined {
  return options.find((o) => o.value === picked) ?? options.find((o) => o.isDefault);
}
