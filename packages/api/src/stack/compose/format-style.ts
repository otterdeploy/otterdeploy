/**
 * How a readable compose file looks: which keys come first, which collections
 * stay inline, how each scalar is quoted. Works on a parsed document in place;
 * ./format.ts owns when it runs and proves the result still means the same.
 */
import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  type Pair,
  Scalar,
  visit,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";

const ROOT_ORDER = ["name", "version", "include", "services", "volumes", "networks", "configs"];

const SERVICE_ORDER = [
  "<<",
  "extends",
  "image",
  "build",
  "platform",
  "pull_policy",
  "container_name",
  "hostname",
  "user",
  "working_dir",
  "entrypoint",
  "command",
  "init",
  "environment",
  "env_file",
  "ports",
  "expose",
  "volumes",
  "tmpfs",
  "configs",
  "secrets",
  "depends_on",
  "healthcheck",
  "networks",
  "network_mode",
  "extra_hosts",
  "dns",
  "restart",
  "stop_signal",
  "stop_grace_period",
  "deploy",
  "labels",
  "logging",
];

const HEALTHCHECK_ORDER = ["test", "interval", "timeout", "retries", "start_period"];

/** Longest inline list (`["CMD", "true"]`) a hand-written file keeps inline. */
const INLINE_LIST_WIDTH = 80;

function keyText(pair: Pair): string | null {
  const key = pair.key;
  if (typeof key === "string") return key;
  if (!isScalar(key)) return null;
  // `<<` composes to a Symbol once merge keys are on.
  return typeof key.value === "symbol" ? "<<" : String(key.value);
}

/** The mapping under `key`, when it is written as one (not an alias to it). */
export function childMap(map: YAMLMap, key: string): YAMLMap | null {
  const child = map.items.find((pair) => keyText(pair) === key)?.value;
  return isMap(child) ? child : null;
}

/** Known keys by `rank`, then the rest in the order they were written. */
function sortKeys(map: YAMLMap, rank: (key: string) => number): void {
  const position = (pair: Pair) => {
    const at = rank(keyText(pair) ?? "");
    return at === -1 ? Number.POSITIVE_INFINITY : at;
  };
  const ranked = map.items.map((pair, index) => ({ pair, index, at: position(pair) }));
  ranked.sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1));
  map.items = ranked.map(({ pair }) => pair);
  // The blank line that set this key apart from the one above it.
  const first = map.items[0]?.key;
  if (isNode(first)) first.spaceBefore = false;
}

/** The parser hangs the comment above a mapping's first key on the mapping.
 *  Give it to the key, so it moves with the line it describes. */
function commentToFirstKey(map: YAMLMap): void {
  const first = map.items[0]?.key;
  if (!map.commentBefore || !isNode(first)) return;
  first.commentBefore = map.commentBefore;
  map.commentBefore = undefined;
}

function hasAnchor(node: unknown): boolean {
  if (!isNode(node)) return false;
  let found = false;
  visit(node, {
    Node: (_key, child) => {
      if (isAlias(child) || !child.anchor) return undefined;
      found = true;
      return visit.BREAK;
    },
  });
  return found;
}

/** Services first, and inside each one what it runs before how it is wired.
 *  The services themselves, and every variable, keep the order they came in. */
export function orderKeys(doc: Document.Parsed, root: YAMLMap): void {
  // The comment on the very first line describes the file, not its first key.
  const top = root.items[0]?.key;
  if (isNode(top) && top.commentBefore && !doc.commentBefore) {
    doc.commentBefore = top.commentBefore;
    top.commentBefore = undefined;
  }
  // An anchor has to come before the aliases that use it, so an `x-defaults:
  // &defaults` block goes above `services`; any other extension goes last.
  const anchored = new Set(
    root.items.flatMap((pair) => {
      const key = keyText(pair);
      return key?.startsWith("x-") && hasAnchor(pair.value) ? [key] : [];
    }),
  );
  const aboveServices = ROOT_ORDER.indexOf("services") - 0.5;
  sortKeys(root, (key) => (anchored.has(key) ? aboveServices : ROOT_ORDER.indexOf(key)));
  for (const { value: service } of childMap(root, "services")?.items ?? []) {
    if (!isMap(service)) continue;
    commentToFirstKey(service);
    sortKeys(service, (key) => SERVICE_ORDER.indexOf(key));
    const healthcheck = childMap(service, "healthcheck");
    if (!healthcheck) continue;
    commentToFirstKey(healthcheck);
    sortKeys(healthcheck, (key) => HEALTHCHECK_ORDER.indexOf(key));
  }
}

/** A blank line between sections, and between services in a file that had no
 *  spacing of its own. */
export function spaceOut(root: YAMLMap, machineWritten: boolean): void {
  for (const map of [root, machineWritten ? childMap(root, "services") : null]) {
    map?.items.forEach((pair, index) => {
      if (index > 0 && isNode(pair.key)) pair.key.spaceBefore = true;
    });
  }
}

/** `["CMD", "pg_isready"]`: short, scalars only. */
function readsWellInline(seq: YAMLSeq): boolean {
  let width = 0;
  for (const item of seq.items) {
    if (!isScalar(item) || item.comment || item.commentBefore) return false;
    const text = String(item.value);
    if (text.includes("\n")) return false;
    width += text.length + 4;
  }
  return width <= INLINE_LIST_WIDTH;
}

/** Only the spelling changes: the serializer still quotes any string that would
 *  otherwise read as a number, a boolean or null. */
function styleScalar(scalar: Scalar, machineWritten: boolean): void {
  if (typeof scalar.value === "string") {
    if (scalar.value.includes("\n")) scalar.type = Scalar.BLOCK_LITERAL;
    else if (machineWritten) scalar.type = undefined;
    return;
  }
  // JSON has to spell out `null`; a named volume reads better as `data:`.
  if (scalar.value === null && machineWritten) scalar.source = undefined;
}

/** Block collections, block scalars for multi-line strings, quoted ports. */
export function styleNodes(doc: Document.Parsed, machineWritten: boolean): void {
  visit(doc, {
    Scalar: (_key, node) => styleScalar(node, machineWritten),
    Map: (_key, node) => {
      if (node.items.length > 0) node.flow = false;
    },
    Seq: (_key, node) => {
      if (node.items.length === 0) return;
      if (machineWritten || !readsWellInline(node)) node.flow = false;
    },
  });
  // Ports are always quoted, whatever they look like: `22:22` is a base-60
  // number to a YAML 1.1 reader, and a half-quoted list reads as a mistake.
  visit(doc, {
    Pair: (_key, pair) => {
      const key = keyText(pair);
      if ((key !== "ports" && key !== "expose") || !isSeq(pair.value)) return;
      for (const item of pair.value.items) {
        if (isScalar(item) && typeof item.value === "string") item.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });
}
