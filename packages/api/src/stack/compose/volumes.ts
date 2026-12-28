/** The `volumes:` of a compose service, and which of them are not mounted. */
import { isJsonObject as isObj } from "@otterdeploy/shared/json";

import type { ParsedMount } from "./types";

import { allowedHostBindPaths, isGrantableHostBind } from "../../lib/host-binds";

const GRANT_NOTICE =
  "is mounted only after an installation administrator grants this stack access to it. " +
  "It is root on the host.";

/** The parser cannot know a stack's grants. Whoever does drops the notice that
 *  asks for one which was given. */
export function withoutGrantNotices(warnings: readonly string[]): string[] {
  return warnings.filter((warning) => !warning.endsWith(GRANT_NOTICE));
}

/**
 * Warn when a bind names a host path the platform will not mount.
 *
 * A denied bind used to disappear in silence: the stack applied "successfully"
 * and the container then failed for a reason that pointed at the image rather
 * than at us (Dozzle: "Could not connect to any Docker Engine"). The mount is
 * still dropped. This only makes the drop say so, at parse time, where the
 * wizard already renders warnings.
 */
function warnUnmountableBind(mount: ParsedMount, service: string, warnings: string[]): void {
  if (mount.type !== "bind" || !mount.source?.startsWith("/")) return;
  // A listed path is still not mounted until an installation administrator
  // grants it to this stack. The parser has no stack, so it cannot
  // know whether that grant exists; it says what the grant is instead.
  const head = `service "${service}": host path "${mount.source}"`;
  warnings.push(
    isGrantableHostBind(mount.source)
      ? `${head} ${GRANT_NOTICE}`
      : `${head} is not mounted. Compose stacks are confined to their own files. Host paths ` +
          `an installation administrator can grant a stack: ${allowedHostBindPaths().join(", ")}`,
  );
}

/** Mounts that are read and then not made. */
function warnUnkeptMount(mount: ParsedMount, service: string, warnings: string[]): void {
  if (mount.type === "tmpfs") {
    warnings.push(`service "${service}": the tmpfs mount at ${mount.target} is not supported`);
  } else if (mount.type === "volume" && !mount.source) {
    warnings.push(
      `service "${service}": the volume at ${mount.target} has no name and is not mounted. ` +
        `Name it (\`data:${mount.target}\`) to keep what is written there`,
    );
  }
}

export function normalizeVolumes(v: unknown, service: string, warnings: string[]): ParsedMount[] {
  if (!Array.isArray(v)) return [];
  const out: ParsedMount[] = [];
  for (const entry of v) {
    if (isObj(entry)) {
      const target = typeof entry.target === "string" ? entry.target : null;
      if (!target) continue;
      const type = entry.type === "bind" || entry.type === "tmpfs" ? entry.type : "volume";
      // Bind sources (host paths) are recorded as-is; the deploy-time compiler
      // resolves them against the materialized stack tree (see reconcile-map),
      // or mounts them for real when the path is allowlisted (lib/host-binds).
      const mount: ParsedMount = {
        type,
        ...(typeof entry.source === "string" ? { source: entry.source } : {}),
        target,
        readOnly: entry.read_only === true,
      };
      warnUnmountableBind(mount, service, warnings);
      warnUnkeptMount(mount, service, warnings);
      out.push(mount);
      continue;
    }
    if (typeof entry !== "string") continue;
    const mount = parseVolumeString(entry);
    if (!mount) continue;
    warnUnmountableBind(mount, service, warnings);
    warnUnkeptMount(mount, service, warnings);
    out.push(mount);
  }
  return out;
}

/** "source:target[:ro]" | "/target" (anonymous). A source starting with "/" or
 *  "." is a host bind (resolved to the materialized stack dir at deploy); else
 *  a named volume. */
function parseVolumeString(raw: string): ParsedMount | null {
  const parts = raw.split(":");
  if (parts.length === 1) {
    return { type: "volume", target: parts[0] ?? raw, readOnly: false };
  }
  const source = parts[0] ?? "";
  const target = parts[1] ?? "";
  const mode = parts[2];
  const isBind = source.startsWith("/") || source.startsWith(".");
  return {
    type: isBind ? "bind" : "volume",
    source,
    target,
    readOnly: mode === "ro",
  };
}
