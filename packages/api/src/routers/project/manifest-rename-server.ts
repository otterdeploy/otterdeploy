/**
 * A server's name inside a manifest document. Manifests name machines instead
 * of giving ids, so that one can be kept in a repo and applied elsewhere
 * (`server` in stack/manifest/schema.ts), and a renamed server has to be
 * renamed there too. PURE.
 */
import type { JsonObject, JsonValue } from "@otterdeploy/shared/json";

import { isJsonObject } from "@otterdeploy/shared/json";

const COLLECTIONS = ["services", "databases", "composes"] as const;

/** Every value of `parent[key]` through `change`; `parent` itself when none of
 *  them is different. */
function mapEntries(
  parent: JsonObject,
  key: string,
  change: (entry: JsonObject) => JsonObject,
): JsonObject {
  const entries = parent[key];
  if (!isJsonObject(entries)) return parent;
  let changed = false;
  const next: Record<string, JsonValue> = {};
  for (const [name, entry] of Object.entries(entries)) {
    if (entry === undefined) continue;
    const value = isJsonObject(entry) ? change(entry) : entry;
    changed ||= value !== entry;
    next[name] = value;
  }
  return changed ? { ...parent, [key]: next } : parent;
}

/** `doc` with every resource placed on `from` placed on `to`, in the base and
 *  in each environment's overrides. The same object when it names no such
 *  server. */
export function renameServerIn(doc: JsonObject, from: string, to: string): JsonObject {
  const rename = (entry: JsonObject) => (entry.server === from ? { ...entry, server: to } : entry);
  const inCollections = (block: JsonObject) =>
    COLLECTIONS.reduce((acc, collection) => mapEntries(acc, collection, rename), block);
  return mapEntries(inCollections(doc), "environments", inCollections);
}
