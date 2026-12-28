/**
 * A compose service's `build.args`, resolved the way `docker compose build`
 * resolves them, with the stack's variables in the place of the shell.
 *
 *   - `KEY: value` / `- KEY=value`: `${VAR}` refs are filled in. A variable
 *     that is set nowhere and has no default leaves a blank, as it does in the
 *     rest of the file.
 *   - `KEY:` / `- KEY`: the variable of the same name. Without one the arg is
 *     not passed at all, so the Dockerfile's own default stands.
 *
 * Both read the stack's variables ONLY. `docker build --build-arg KEY` would
 * take a missing value from the environment of the docker CLI, which here is
 * the builder's own and holds the platform's secrets, so a name is never
 * passed without its value.
 */

import type { StackBuildVars } from "@otterdeploy/api/routers/compose/build-vars";
import type { ParsedBuild } from "@otterdeploy/api/stack/compose/types";

import {
  collectFileVarRefs,
  passthroughEnvValues,
  substituteComposeEnv,
} from "@otterdeploy/api/routers/compose/env";

import { maskableValues } from "./run-process";

export interface ComposeBuildArgs {
  values: Record<string, string>;
  /** Args without a value whose variable is not set: `values` has no entry. */
  unset: string[];
  /** Strings the build log must not show. */
  secrets: string[];
  /** What the person should know about a value that is likely not what they
   *  meant. Names only, never values. */
  warnings: string[];
}

/** The secret variables one arg's value is made of. */
function secretSources(
  key: string,
  written: string | undefined,
  secretKeys: ReadonlySet<string>,
): string[] {
  const names = written === undefined ? [key] : collectFileVarRefs(written).map((ref) => ref.name);
  return names.filter((name) => secretKeys.has(name));
}

export function resolveComposeBuildArgs(
  build: ParsedBuild,
  { vars, secretKeys }: StackBuildVars,
): ComposeBuildArgs {
  const written = build.args ?? {};
  const passthrough = build.passthroughArgs ?? [];
  const { env, missing } = substituteComposeEnv(written, vars);
  const values = { ...env, ...passthroughEnvValues(passthrough, vars) };

  const secretValues = new Set<string>();
  const secretPairs: string[] = [];
  const unresolved: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value.includes("${{")) unresolved.push(key);
    const sources = secretSources(key, written[key], secretKeys);
    if (sources.length === 0) continue;
    for (const name of sources) secretValues.add(vars[name] ?? "");
    // A secret too short to mask wherever it occurs is still hidden here.
    if (value) secretPairs.push(`${key}=${value}`);
  }

  return {
    values,
    unset: passthrough.filter((key) => !Object.hasOwn(values, key)),
    // The bare values first: what is left of a pair then still names its arg.
    secrets: [...maskableValues(secretValues), ...secretPairs],
    warnings: [
      ...missing.map(
        (name) => `build.args: the variable ${name} is not set on this stack, so it is blank`,
      ),
      ...unresolved.map(
        (key) =>
          `build.args: ${key} still contains a \${{…}} reference. Build args can only use ` +
          "the variables of this stack and its project",
      ),
    ],
  };
}
