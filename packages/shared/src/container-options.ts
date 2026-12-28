/**
 * How a container is set up beyond its image, command and env: the compose keys
 * that Docker takes one to one. Every field is absent unless it was asked for.
 *
 * Type aliases, not interfaces: aliases keep the implicit index signature that
 * lets these go into jsonb columns and snapshots.
 */

/** A filesystem in memory, empty at every start. */
// oxlint-disable-next-line typescript/consistent-type-definitions
export type TmpfsOption = {
  target: string;
  sizeBytes?: number;
  /** File mode of its root, as a number (0o1777). */
  mode?: number;
};

// oxlint-disable-next-line typescript/consistent-type-definitions
export type ContainerOptions = {
  hostname?: string;
  /** The file's `hostname` when this service does not have it: it already ran
   *  under another name when the platform began to honour the key. */
  hostnameNotApplied?: string;
  workingDir?: string;
  /** Docker's own init as process 1, which reaps what the app leaves behind. */
  init?: boolean;
  shmSizeBytes?: number;
  tmpfs?: TmpfsOption[];
  ulimits?: Array<{ name: string; soft: number; hard: number }>;
  /** Extra lines in the container's /etc/hosts. */
  extraHosts?: Array<{ host: string; address: string }>;
  /** Without the `CAP_` prefix. What the file asks for; what a stack may have
   *  is checked when it deploys. */
  capAdd?: string[];
  capDrop?: string[];
  sysctls?: Record<string, string>;
};
