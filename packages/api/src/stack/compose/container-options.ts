/**
 * The compose keys Docker takes one to one (`shm_size`, `ulimits`, `cap_add`,
 * ...), read into {@link ContainerOptions}.
 *
 * Read twice: by the parser, so a value that cannot work is named while the
 * file is edited, and at deploy with the stack's variables filled in. A part
 * that cannot be used is left out and reported, never dropped in silence.
 *
 * PURE and browser-safe, like the parser.
 */
import type { ContainerOptions, TmpfsOption } from "@otterdeploy/shared/container-options";

import { isJsonObject as isObj, type JsonValue } from "@otterdeploy/shared/json";
import { omitUndefined } from "@otterdeploy/shared/object";

import type { Obj } from "./normalize";

import { capabilityName, mayAdd } from "../../lib/capabilities";
import { parseBytes } from "./bytes";
import { capabilityNotice } from "./grants";

const KEYS = [
  "hostname",
  "working_dir",
  "init",
  "shm_size",
  "tmpfs",
  "ulimits",
  "extra_hosts",
  "cap_add",
  "cap_drop",
  "sysctls",
] as const;

/** These keys of a service as the file has them, `${VAR}` and all. A tmpfs in
 *  the long form of `volumes` belongs with `tmpfs`. */
export function containerSection(svc: Obj): Obj {
  const out: Obj = {};
  for (const key of KEYS) {
    const value = svc[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  const mounts = Array.isArray(svc.volumes)
    ? svc.volumes.filter((v) => isObj(v) && v.type === "tmpfs")
    : [];
  if (mounts.length === 0) return out;
  return { ...out, tmpfs: [...listOf(out.tmpfs), ...mounts] };
}

type Report = (problem: string) => void;

const textOf = (v: unknown): string =>
  typeof v === "string" ? v.trim() : typeof v === "object" || v === undefined ? "" : String(v);

const listOf = (v: JsonValue | undefined): JsonValue[] =>
  Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];

const orAbsent = <T>(items: T[]): T[] | undefined => (items.length > 0 ? items : undefined);

function sizeOf(v: unknown, key: string, report: Report): number | undefined {
  if (textOf(v) === "") return undefined;
  const bytes = parseBytes(v);
  if (bytes) return bytes;
  report(`\`${key}: ${textOf(v)}\` is not a size and is ignored`);
  return undefined;
}

/** What a tmpfs mount has anyway. */
const TMPFS_DEFAULTS = new Set(["rw", "noexec", "nosuid", "nodev"]);

function tmpfsOf(target: string, settings: Array<[string, unknown]>, report: Report): TmpfsOption {
  const out: TmpfsOption = { target };
  for (const [name, value] of settings) {
    if (name === "size") {
      const size = sizeOf(value, `tmpfs ${target}: size`, report);
      if (size) out.sizeBytes = size;
    } else if (name === "mode" && /^0?o?[0-7]{3,5}$/.test(textOf(value))) {
      // Octal, however it is written: YAML 1.2 reads `1777` as a decimal.
      out.mode = parseInt(textOf(value).replace("o", ""), 8);
    } else if (!TMPFS_DEFAULTS.has(name)) {
      report(`the option \`${name}\` of the tmpfs at ${target} is ignored`);
    }
  }
  return out;
}

/** `/run`, `/run:size=64m,mode=1777`, or the long form of `volumes`. */
function readTmpfs(v: JsonValue | undefined, report: Report): TmpfsOption[] | undefined {
  const mounts = new Map<string, TmpfsOption>();
  for (const entry of listOf(v)) {
    const long = isObj(entry);
    const [path = "", settings = ""] = long ? [textOf(entry.target)] : textOf(entry).split(":");
    if (path === "") continue;
    const pairs = settings.split(",").filter(Boolean);
    const own = long && isObj(entry.tmpfs) ? Object.entries(entry.tmpfs) : [];
    mounts.set(
      path,
      tmpfsOf(
        path,
        long ? own : pairs.map((pair) => [pair.split("=")[0] ?? "", pair.split("=")[1]]),
        report,
      ),
    );
  }
  return orAbsent([...mounts.values()]);
}

/** Not `nice` and `rtprio`: they let a container push ahead of everything else
 *  on the server, which other stacks share. */
const ULIMITS = new Set(
  "core cpu data fsize locks memlock msgqueue nofile nproc rss rttime sigpending stack".split(" "),
);

function readUlimits(v: JsonValue | undefined, report: Report) {
  if (!isObj(v)) return undefined;
  const out: Array<{ name: string; soft: number; hard: number }> = [];
  for (const [name, limit] of Object.entries(v)) {
    const own = isObj(limit) ? limit : { soft: limit, hard: limit };
    const [soft, hard] = [textOf(own.soft ?? own.hard), textOf(own.hard ?? own.soft)];
    if (soft === "" || hard === "") continue;
    if (ULIMITS.has(name) && [soft, hard].every((n) => /^(-1|\d+)$/.test(n))) {
      out.push({ name, soft: Number(soft), hard: Number(hard) });
    } else {
      report(
        ULIMITS.has(name)
          ? `\`ulimits.${name}\` is not a number and is ignored`
          : `\`ulimits.${name}\` is not supported and ignored`,
      );
    }
  }
  return orAbsent(out);
}

/** `db:10.0.0.1`, `db=10.0.0.1`, `v6=[::1]`, or a map of host to address(es). */
function readExtraHosts(v: JsonValue | undefined, report: Report) {
  const pairs = isObj(v)
    ? Object.entries(v).flatMap(([host, own]) =>
        listOf(own).map((address): [string, string] => [host, textOf(address)]),
      )
    : listOf(v).map((entry): [string, string] => {
        const line = textOf(entry);
        const at = line.includes("=") ? line.indexOf("=") : line.indexOf(":");
        return at === -1 ? [line, ""] : [line.slice(0, at), line.slice(at + 1)];
      });
  const out: Array<{ host: string; address: string }> = [];
  for (const [host, written] of pairs) {
    const address = written.trim().replace(/^\[(.*)\]$/, "$1");
    if (host === "") continue;
    if (address === "host-gateway" || /^[0-9a-f]*[.:][0-9a-f.:]+$/i.test(address)) {
      out.push({ host: host.trim(), address });
    } else {
      report(`\`extra_hosts: ${host}\` has no IP address and is ignored`);
    }
  }
  return orAbsent(out);
}

function readCapabilities(v: JsonValue | undefined, key: string, report: Report) {
  const out = new Set<string>();
  for (const written of listOf(v).map(textOf).filter(Boolean)) {
    const name = capabilityName(written);
    if (name) out.add(name);
    else report(`\`${key}: ${written}\` is not a capability and is ignored`);
  }
  return orAbsent([...out]);
}

/** Those a container has a copy of its own of. Docker refuses to start one
 *  that asks for any other, because it would change the server's. */
const OWN_SYSCTL =
  /^(net\..+|fs\.mqueue\..+|kernel\.(msgmax|msgmnb|msgmni|sem|shmall|shmmax|shmmni|shm_rmid_forced))$/;

function readSysctls(v: JsonValue | undefined, report: Report) {
  const pairs = isObj(v)
    ? Object.entries(v).map(([name, value]): [string, string] => [name, textOf(value)])
    : listOf(v).map((entry): [string, string] => {
        const [name = "", ...value] = textOf(entry).split("=");
        return [name.trim(), value.join("=").trim()];
      });
  const out: Record<string, string> = {};
  for (const [name, value] of pairs) {
    if (value === "") continue;
    if (OWN_SYSCTL.test(name)) out[name] = value;
    else report(`\`sysctls: ${name}\` belongs to the server, not to a container, and is ignored`);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** `value` with every string in it put through `fill`. */
function filled(value: JsonValue, fill: (text: string) => string): JsonValue {
  if (typeof value === "string") return fill(value);
  if (Array.isArray(value)) return value.map((entry) => filled(entry, fill));
  if (!isObj(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, own]) => [key, own === undefined ? null : filled(own, fill)]),
  );
}

/** Before the variables are known, what depends on one is left open. */
const literalOnly = (text: string) => (text.includes("$") ? "" : text);

interface ContainerReading {
  options: ContainerOptions;
  /** What is not used and why, and what an administrator has to allow. */
  problems: string[];
}

/** `fill` resolves the variables in a value. Without it, only what the file
 *  says outright is read. */
export function readContainerOptions(
  section: Obj,
  fill: (text: string) => string = literalOnly,
): ContainerReading {
  const problems: string[] = [];
  const report = (problem: string) => void problems.push(problem);
  const raw = filled(section, fill);
  if (!isObj(raw)) return { options: {}, problems };
  const init = textOf(raw.init);
  const options = omitUndefined({
    hostname: textOf(raw.hostname) || undefined,
    workingDir: textOf(raw.working_dir) || undefined,
    init: init === "" ? undefined : init === "true",
    shmSizeBytes: sizeOf(raw.shm_size, "shm_size", report),
    tmpfs: readTmpfs(raw.tmpfs, report),
    ulimits: readUlimits(raw.ulimits, report),
    extraHosts: readExtraHosts(raw.extra_hosts, report),
    capAdd: readCapabilities(raw.cap_add, "cap_add", report),
    capDrop: readCapabilities(raw.cap_drop, "cap_drop", report),
    sysctls: readSysctls(raw.sysctls, report),
  });
  for (const capability of options.capAdd ?? []) {
    if (!mayAdd(capability, [])) report(capabilityNotice(capability));
  }
  return { options, problems };
}
