/**
 * Linux capabilities a stack may give its containers.
 *
 * Docker starts a container with a small set; a compose file asking for one of
 * those asks for nothing new. Any other widens what the container can do to the
 * server and to everyone else on it (SYS_ADMIN is as good as root there), so it
 * needs an installation administrator's grant, for that one stack and by name:
 * a grant of NET_ADMIN does not cover a file that later asks for SYS_ADMIN.
 *
 * Browser-safe, like the compose parser that uses it.
 */

/** What Docker gives every container. */
const DEFAULT = new Set(
  (
    "AUDIT_WRITE CHOWN DAC_OVERRIDE FOWNER FSETID KILL MKNOD NET_BIND_SERVICE NET_RAW SETFCAP " +
    "SETGID SETPCAP SETUID SYS_CHROOT"
  ).split(" "),
);

const KNOWN = new Set([
  ...DEFAULT,
  ...(
    "ALL AUDIT_CONTROL AUDIT_READ BLOCK_SUSPEND BPF CHECKPOINT_RESTORE DAC_READ_SEARCH IPC_LOCK " +
    "IPC_OWNER LEASE LINUX_IMMUTABLE MAC_ADMIN MAC_OVERRIDE NET_ADMIN NET_BROADCAST PERFMON " +
    "SYS_ADMIN SYS_BOOT SYS_MODULE SYS_NICE SYS_PACCT SYS_PTRACE SYS_RAWIO SYS_RESOURCE SYS_TIME " +
    "SYS_TTY_CONFIG SYSLOG WAKE_ALARM"
  ).split(" "),
]);

/** `cap_net_admin` and `NET_ADMIN` are one; null for a name Linux has not. */
export function capabilityName(written: string): string | null {
  const name = written.trim().toUpperCase().replace(/^CAP_/, "");
  return KNOWN.has(name) ? name : null;
}

/** May a container have `capability`, given what its stack was granted? */
export function mayAdd(capability: string, granted: readonly string[]): boolean {
  return DEFAULT.has(capability) || granted.includes(capability) || granted.includes("ALL");
}
