/**
 * Compose `${VAR}` interpolation against the project variable bag.
 *
 * Compose uses shell-style `${VAR}` / `${VAR:-default}`, and `$$` escapes a
 * literal `$`. We resolve refs from the project's variables; unknown refs
 * (with no default) become empty and are reported in `missing` so the UI can
 * offer to promote them to project variables. See docs/designs/compose.md.
 */

// $$ (escape) | ${NAME} | ${NAME:-default}
const REF = /\$(\$)?\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Resolve compose `${VAR}` / `${VAR:-default}` refs in a single string against
 * the project variables. `$$` escapes a literal `$`. Unknown refs (no default)
 * collapse to empty and are collected in `missing`. Compose applies this to
 * EVERY string field (image, command, ports, env) not just env values.
 */
export function interpolate(
  value: string,
  vars: Record<string, string>,
  missing?: Set<string>,
): string {
  return value.replace(
    REF,
    (_m: string, escape: string | undefined, name: string, def: string | undefined) => {
      // `$${VAR}` → literal `${VAR}` (compose escape), no substitution.
      if (escape) return `\${${name}${def != null ? `:-${def}` : ""}}`;
      const resolved = vars[name];
      if (resolved != null) return resolved;
      if (def != null) return def;
      missing?.add(name);
      return "";
    },
  );
}

/**
 * {@link interpolate} for a string the container's own shell also expands (a
 * healthcheck): a ref the bag cannot answer is left as written, because the
 * container's environment may well answer it.
 */
export function interpolateKnown(value: string, vars: Record<string, string>): string {
  const missing = new Set<string>();
  const resolved = interpolate(value, vars, missing);
  if (missing.size === 0) return resolved;
  const asWritten = Object.fromEntries([...missing].map((name) => [name, `\${${name}}`]));
  return interpolate(value, { ...vars, ...asWritten });
}

export function substituteComposeEnv(
  env: Record<string, string>,
  projectVars: Record<string, string>,
): { env: Record<string, string>; missing: string[] } {
  const out: Record<string, string> = {};
  const missing = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    out[key] = interpolate(value, projectVars, missing);
  }
  return { env: out, missing: [...missing] };
}

/**
 * A bare `environment` key's value: the same-named stack variable, the way
 * compose reads it from the shell it runs in. A key with no such variable is
 * left out entirely, so an `env_file` value for it still applies and anything
 * else stays UNSET in the container, never `""`.
 */
export function passthroughEnvValues(
  keys: readonly string[],
  projectVars: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = projectVars[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The variables the file itself gives a service. */
export function fileEnvOf(
  svc: { env: Record<string, string>; passthroughEnv: readonly string[] },
  projectVars: Record<string, string>,
): Record<string, string> {
  const { env } = substituteComposeEnv(svc.env, projectVars);
  return { ...env, ...passthroughEnvValues(svc.passthroughEnv, projectVars) };
}

export interface ComposeVarRef {
  name: string;
  /** The `:-default` if the file provides one, else null (value required). */
  default: string | null;
}

/**
 * Accumulate one string's `${VAR}` refs into `found`, keyed by name and
 * preferring a default if any occurrence supplies one. `$$`-escaped refs are
 * ignored. Shared by both collectors below so the two cannot drift on what
 * counts as a ref.
 */
function scanRefs(value: string | null | undefined, found: Map<string, string | null>): void {
  if (!value) return;
  for (const m of value.matchAll(REF)) {
    if (m[1]) continue; // `$$` escape, not a real ref
    const name = m[2];
    if (!name) continue;
    const def = m[3] ?? null;
    const prev = found.get(name);
    // First sighting, or fill in a default we didn't have yet.
    if (!found.has(name) || (prev == null && def != null)) found.set(name, def);
  }
}

const toRefs = (found: Map<string, string | null>): ComposeVarRef[] =>
  [...found].map(([name, def]) => ({ name, default: def }));

/**
 * Every `${VAR}` ref in one raw file's text.
 *
 * The counterpart to `collectVarRefs` for a supporting file a stack ships
 * (`ComposeFile.interpolate`). Those refs resolve from the same variable bag
 * at materialize time, so the wizard has to prompt for them exactly like the
 * compose file's own — otherwise a key that lives ONLY in a config file is
 * never asked for, renders empty, and the container fails on its own schema.
 * That is how NetBird's `authSecret` shipped blank and crash-looped.
 */
export function collectFileVarRefs(content: string): ComposeVarRef[] {
  const found = new Map<string, string | null>();
  scanRefs(content, found);
  return toRefs(found);
}

/**
 * Every `${VAR}` ref across a parsed compose file's string fields (image,
 * command, entrypoint, env values, build args). Drives the wizard's "fill in these
 * variables" step.
 */
export function collectVarRefs(parsed: {
  services: Array<{
    image: string | null;
    command: string[] | null;
    entrypoint: string[] | null;
    env: Record<string, string>;
    build?: { args?: Record<string, string> } | null;
  }>;
}): ComposeVarRef[] {
  const found = new Map<string, string | null>();
  const scan = (value: string | null | undefined) => scanRefs(value, found);
  for (const svc of parsed.services) {
    scan(svc.image);
    svc.command?.forEach(scan);
    svc.entrypoint?.forEach(scan);
    Object.values(svc.env).forEach(scan);
    Object.values(svc.build?.args ?? {}).forEach(scan);
  }
  return toRefs(found);
}
