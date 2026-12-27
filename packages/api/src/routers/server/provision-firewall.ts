/**
 * CrowdSec firewall bouncer for freshly-provisioned nodes. The manager's
 * nftables bouncer only protects the manager: direct traffic to an added
 * node (its SSH, published ports) is unfiltered unless the node runs its own
 * bouncer against the manager's LAPI. This registers a per-node API key on
 * the agent (revocable independently), installs the deb (packagecloud, noble
 * pinned, no dist for newer Ubuntus yet), writes the config, and starts the
 * systemd service. Best-effort by design: a bouncer failure must never fail
 * an otherwise-joined node.
 *
 * Reachability caveat the operator owns: LAPI binds to the host loopback by
 * default: multi-node installs must set CROWDSEC_LAPI_BIND to the manager
 * address the nodes dial (the swarm manager/mesh IP). The install script
 * probes /health and says so when it can't connect.
 */
import type { Privilege } from "./provision";
import type { SshSession } from "./ssh-exec";

import { cscliRun } from "../firewall/cscli";

export interface NodeBouncerTarget {
  /** Host the operator typed, used (sanitized) as the bouncer name. */
  nodeHost: string;
  /** "<ip>:2377" swarm join target; the LAPI is assumed on the same address. */
  managerAddr: string;
  privilege: Privilege;
}

const bouncerName = (host: string) => `firewall-${host.replace(/[^a-zA-Z0-9._-]/g, "-")}`;

/** "<ip>:2377" / "[v6]:2377" → the bare address the node dials. */
export function managerHostOf(managerAddr: string): string {
  if (managerAddr.startsWith("[")) return managerAddr.slice(0, managerAddr.indexOf("]") + 1);
  return managerAddr.split(":")[0] ?? managerAddr;
}

/** Register (or re-register) the node's own LAPI key. Null ⇒ agent down. */
async function registerNodeBouncer(name: string): Promise<string | null> {
  // Re-provision safe: drop a stale registration, then mint fresh.
  await cscliRun('cscli bouncers delete "$1" >/dev/null 2>&1 || true', [name]);
  const out = await cscliRun('cscli bouncers add "$1" -o raw', [name]);
  if (out === null) return null;
  if (/error|failed|already exists/i.test(out)) return null;
  // `-o raw` prints exactly the key; keep the last non-empty line defensively.
  const key = out
    .trim()
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .at(-1)
    ?.trim();
  return key && key.length >= 16 ? key : null;
}

/** Exit code the script uses for "not an apt distro" (narrated, non-fatal). */
export const UNSUPPORTED_DISTRO_EXIT = 90;

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Reading and rewriting the bouncer's config. Same functions as
 * scripts/install.sh (which does this for the primary): change them together.
 *
 * `render_bouncer_config` takes the current config on stdin and prints it on
 * our LAPI and key, everything else kept. A missing `nftables_hooks` means
 * "input" only, which never sees traffic forwarded to a published container
 * port. The key goes through the environment, not argv, where `ps` shows it.
 *
 * `bouncer_covers_forward` says whether a config also filters that forwarded
 * traffic. Only an operator's own hook list can say no: it is never edited.
 */
const BOUNCER_CONFIG_FUNCTIONS = String.raw`render_bouncer_config() {
  BOUNCER_URL="$1" BOUNCER_KEY="$2" awk '
    /^mode:/           { mode = 1 }
    /^nftables_hooks:/ { hooks = 1 }
    /^api_url:/        { if (!url++) print "api_url: " ENVIRON["BOUNCER_URL"]; next }
    /^api_key:/        { if (!key++) print "api_key: " ENVIRON["BOUNCER_KEY"]; next }
    { print }
    END {
      if (!mode)  print "mode: nftables"
      if (!url)   print "api_url: " ENVIRON["BOUNCER_URL"]
      if (!key)   print "api_key: " ENVIRON["BOUNCER_KEY"]
      if (!hooks) print "nftables_hooks:\n  - input\n  - forward"
    }'
}
bouncer_covers_forward() {
  awk '
    /^mode:/ && !/nftables/ { iptables = 1 }
    /^[^ \t#-]/ { hooks = /^nftables_hooks:/; chains = /^iptables_(v4_)?chains:/ }
    hooks  && !/^[ \t]*#/ && /forward/             { nft = 1 }
    chains && !/^[ \t]*#/ && /FORWARD|DOCKER-USER/ { ipt = 1 }
    END { exit !(iptables ? ipt : nft) }'
}`;

/** Write the config: only our URL and key change, and what was there before
 *  this run is backed up. Every run mints a new key (registerNodeBouncer), so
 *  only a changed URL means the host's own bouncer was taken over. */
const WRITE_BOUNCER_CONFIG = String.raw`$S mkdir -p /etc/crowdsec/bouncers
old="$($S cat "$BOUNCER_CONFIG" 2>/dev/null || true)"
[ -n "$old" ] || old="mode: nftables
update_frequency: 10s
log_mode: file
log_dir: /var/log/
log_level: info"
new="$(printf '%s\n' "$old" | render_bouncer_config "$lapi_url" "$key")"
if [ "$new" != "$old" ]; then
  if [ "$had_config" = true ]; then
    backup="$BOUNCER_CONFIG.bak-$(date +%Y%m%d-%H%M%S)"
    $S cp -p "$BOUNCER_CONFIG" "$backup"
    echo "previous bouncer config saved as $backup"
    if [ "$(printf '%s\n' "$old" | grep '^api_url:' || true)" != "api_url: $lapi_url" ]; then
      echo "warning: the CrowdSec firewall bouncer already on this host now takes its block list from otterdeploy's CrowdSec. Its other settings are unchanged."
    fi
  fi
  printf '%s\n' "$new" | $S tee "$BOUNCER_CONFIG" >/dev/null
fi
$S chmod 600 "$BOUNCER_CONFIG"
if ! printf '%s\n' "$new" | bouncer_covers_forward; then
  echo "warning: the CrowdSec firewall bouncer on this host has its own hook list, which skips traffic forwarded to containers, so banned IPs still reach published ports. Add 'forward' to nftables_hooks (or DOCKER-USER to iptables_chains) in $BOUNCER_CONFIG and restart crowdsec-firewall-bouncer."
fi`;

/** `enable --now` leaves a running service on its old key, which the LAPI
 *  refuses, and its block list silently stops updating. Stop and start rather
 *  than restart: a start over leftover tables failed with "operation not
 *  supported". Only the bouncer's own two tables go, and not under `set-only`,
 *  where the operator owns them. */
const RESTART_BOUNCER = String.raw`$S systemctl enable crowdsec-firewall-bouncer
$S systemctl stop crowdsec-firewall-bouncer || true
if [ -z "$( { printf '%s\n' "$new"; $S cat "$BOUNCER_CONFIG.local" 2>/dev/null || true; } | grep -E '^[[:space:]]+set-only:[[:space:]]*(true|yes|on)' || true)" ]; then
  $S nft delete table ip crowdsec >/dev/null 2>&1 || true
  $S nft delete table ip6 crowdsec6 >/dev/null 2>&1 || true
fi
$S systemctl start crowdsec-firewall-bouncer || true
$S systemctl is-active crowdsec-firewall-bouncer`;

/** The remote install script. Values are control-plane-generated (hex key,
 *  ip-derived URL) and single-quoted, so the shell never expands them.
 *  Exported for tests. */
export function firewallBouncerInstallScript(apiUrl: string, apiKey: string, sudo: string): string {
  return [
    "set -e",
    `S="${sudo}"`,
    `if ! command -v apt-get >/dev/null 2>&1; then echo "no apt on this host, install crowdsec-firewall-bouncer manually"; exit ${UNSUPPORTED_DISTRO_EXIT}; fi`,
    "BOUNCER_CONFIG=/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml",
    `lapi_url=${shellQuote(apiUrl)}`,
    `key=${shellQuote(apiKey)}`,
    BOUNCER_CONFIG_FUNCTIONS,
    // Asked before the install: the package brings a default config of its own.
    'had_config=false; if $S test -f "$BOUNCER_CONFIG"; then had_config=true; fi',
    "if ! command -v crowdsec-firewall-bouncer >/dev/null 2>&1; then",
    "\t. /etc/os-release",
    // packagecloud publishes no dist for Ubuntu releases newer than noble:
    // pin it (packages are arch/libc-portable); other distros auto-detect.
    '\tif [ "$ID" = "ubuntu" ]; then PC_ENV="os=ubuntu dist=noble"; else PC_ENV=""; fi',
    "\tcurl -s https://packagecloud.io/install/repositories/crowdsec/crowdsec/script.deb.sh | $S env $PC_ENV bash",
    "\t$S apt-get install -y crowdsec-firewall-bouncer-nftables",
    "fi",
    WRITE_BOUNCER_CONFIG,
    // Reachability probe: non-fatal, but the single most likely footgun.
    `if ! curl -s -m 5 -o /dev/null "${apiUrl.replace(/\/$/, "")}/health"; then echo "warning: LAPI ${apiUrl} not reachable from this node: set CROWDSEC_LAPI_BIND on the manager to an address this node can dial"; fi`,
    RESTART_BOUNCER,
    'echo "firewall bouncer running"',
  ].join("\n");
}

/**
 * Full best-effort flow over an established SSH session: register key →
 * install → start → verify. Narrates every skip/failure; never throws.
 */
export async function installNodeFirewallBouncer(
  session: SshSession,
  target: NodeBouncerTarget,
  onLine: (line: string) => void,
): Promise<void> {
  if (target.privilege === "none") return;
  onLine("── installing CrowdSec firewall bouncer ──");
  const key = await registerNodeBouncer(bouncerName(target.nodeHost));
  if (!key) {
    onLine(
      "crowdsec agent isn't running on the primary. Skipping the firewall bouncer (enable the firewall profile, then re-provision to add it).",
    );
    return;
  }
  const apiUrl = `http://${managerHostOf(target.managerAddr)}:8080/`;
  const sudo = target.privilege === "sudo" ? "sudo" : "";
  const res = await session.runScript(firewallBouncerInstallScript(apiUrl, key, sudo), onLine);
  if (res.exitCode === UNSUPPORTED_DISTRO_EXIT) return; // narrated by the script
  if (res.exitCode !== 0) {
    onLine(
      "⚠ firewall bouncer install failed. The node joined fine, and traffic entering through the manager edge is still filtered, but direct traffic to this node is not. Install crowdsec-firewall-bouncer manually or re-provision.",
    );
    return;
  }
  onLine(`✓ firewall bouncer active (LAPI ${apiUrl})`);
}
