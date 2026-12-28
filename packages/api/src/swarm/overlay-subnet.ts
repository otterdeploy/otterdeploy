/**
 * The subnet a project's overlay network is created on.
 *
 * Docker keeps two default address pools that know nothing of each other: the
 * daemon's local pool (`default-address-pools` in daemon.json) for bridges, and
 * the swarm's pool (`--default-addr-pool` at `swarm init`, 10.0.0.0/8 unless
 * given) for overlays. The installer sets them apart (172.20.0.0/14 and
 * 10.200.0.0/16), but older installs have both on 10.0.0.0/8. There the swarm
 * hands an overlay a /24 a local bridge already holds, the network is created,
 * and every task on it is refused with "invalid pool request: Pool overlaps
 * with other one on this address space" (moby/moby#50011). The swarm's pool
 * cannot be changed after `swarm init`, so an overlay is given an explicit
 * subnet instead, from a range outside both defaults and free of every network
 * the daemon already knows.
 */

/** Overlay subnets come from here: the one RFC 1918 block outside every
 *  default Docker draws from. Not the installer's local and swarm pools
 *  (172.20.0.0/14 and 10.200.0.0/16; both 10.0.0.0/8 on older installs), and
 *  not Docker's stock local pools (172.17-172.31 as /16s, 192.168.0.0/16 as
 *  /20s), which a host without the installer's daemon.json (a joined worker)
 *  still uses. 256 overlays; past that the swarm allocates, as before. */
export const OVERLAY_SUBNET_BASE = "172.16.0.0/16";
const OVERLAY_SUBNET_SIZE = 24;

interface Range {
  start: number;
  end: number;
}

/** An IPv4 CIDR as a [start, end] address range; null for anything else
 *  (IPv6, malformed). */
export function cidrRange(cidr: string): Range | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!match) return null;
  const octets = match.slice(1, 5).map(Number);
  const bits = Number(match[5]);
  if (octets.some((o) => o > 255) || bits > 32) return null;
  const address = octets.reduce((acc, o) => acc * 256 + o, 0);
  const span = 2 ** (32 - bits);
  const start = address - (address % span);
  return { start, end: start + span - 1 };
}

function toCidr(start: number, bits: number): string {
  const octets = [24, 16, 8, 0].map((shift) => Math.floor(start / 2 ** shift) % 256);
  return `${octets.join(".")}/${bits}`;
}

/** Where in the range a name starts looking: any spread will do, as long as
 *  the same name always starts in the same place. */
function startIndex(name: string, count: number): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 1_000_003;
  return hash % count;
}

/**
 * A `/size` subnet inside `base` that overlaps none of `used`, or null when
 * `base` is full (or not a usable IPv4 range). `used` takes every subnet the
 * daemon reports; entries that are not IPv4 CIDRs are ignored.
 *
 * The first free one, or the first from where the name `startAt` lands. Two
 * processes that create networks at the same moment see the same free subnets,
 * so taking the first would give both the same one.
 */
export function pickOverlaySubnet(
  used: readonly string[],
  opts: { base?: string; size?: number; startAt?: string } = {},
): string | null {
  const { base = OVERLAY_SUBNET_BASE, size = OVERLAY_SUBNET_SIZE, startAt } = opts;
  const range = cidrRange(base);
  if (!range || size > 30) return null;
  const taken = used.map(cidrRange).filter((r): r is Range => r !== null);
  const step = 2 ** (32 - size);
  const count = Math.floor((range.end - range.start + 1) / step);
  const first = startAt === undefined || count === 0 ? 0 : startIndex(startAt, count);
  for (let i = 0; i < count; i++) {
    const start = range.start + ((first + i) % count) * step;
    const end = start + step - 1;
    if (!taken.some((t) => t.start <= end && start <= t.end)) return toCidr(start, size);
  }
  return null;
}
