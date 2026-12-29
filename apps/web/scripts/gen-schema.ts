#!/usr/bin/env bun
// Regenerates apps/web/public/otterdeploy.schema.json from the zod
// manifestSchema. The file is served as a static asset so editors
// (VS Code, JetBrains, …) can resolve it via the `$schema` field
// embedded in user-authored otterdeploy.json files.

import type { JsonObject } from "@otterdeploy/shared/json";

import { manifestSchema } from "@otterdeploy/api/manifest";
import { isJsonObject } from "@otterdeploy/shared/json";
import { resolve } from "node:path";
import * as z from "zod";

const generated = z.toJSONSchema(manifestSchema, {
  target: "draft-7",
  // manifestSchema uses z.transform() in a couple of places (e.g. trim
  // helpers); JSON Schema can't express those, so we degrade them to
  // `{}` rather than throwing.
  unrepresentable: "any",
});
if (!isJsonObject(generated)) {
  throw new Error("gen-schema: z.toJSONSchema did not produce a JSON object");
}
const json: JsonObject = generated;

// zod marks `.default({})` fields as required (they're never undefined
// at runtime: the default fills them in). JSON Schema validators in
// editors don't run zod, so users would get "missing property" warnings
// on omitted `services`/`databases`. Strip any key that has a `default`
// from its parent's `required` array so the editor experience matches
// the authoring contract: anything with a default is optional to write.
function relaxDefaultedRequired(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) relaxDefaultedRequired(item);
    return;
  }
  if (!isJsonObject(node)) return;
  const props = isJsonObject(node.properties) ? node.properties : undefined;
  // Zod emits optional never fields as { not: {} }. Don't offer forbidden
  // properties as completions. additionalProperties: false still rejects them.
  if (props && node.additionalProperties === false) {
    for (const [name, prop] of Object.entries(props)) {
      if (isJsonObject(prop) && isJsonObject(prop.not) && !Object.keys(prop.not).length)
        delete props[name];
    }
  }
  const required = node.required;
  if (props && Array.isArray(required)) {
    const remaining = required.filter((key) => {
      if (typeof key !== "string") return true;
      const prop = props[key];
      return !isJsonObject(prop) || !("default" in prop);
    });
    if (remaining.length === 0) delete node.required;
    else node.required = remaining;
  }
  for (const value of Object.values(node)) relaxDefaultedRequired(value);
}
relaxDefaultedRequired(json);

json.$id = "https://otterdeploy.com/otterdeploy.schema.json";
json.title = "Otterdeploy Manifest";
json.description =
  "Schema for otterdeploy.json: the declarative manifest of services + databases for an otterdeploy project.";

const out = resolve(import.meta.dirname, "../public/otterdeploy.schema.json");
await Bun.write(out, `${JSON.stringify(json, null, 2)}\n`);
