/**
 * Compose variable interpolation against the stack's variables.
 *
 * The syntax is Compose's own (./var-syntax.ts). A `${VAR}` that is set nowhere
 * and has no default becomes empty and is reported in `missing`, so the UI can
 * ask for it. See docs/designs/compose.md.
 */
import { parseVarSyntax, type VarRef } from "./var-syntax";

type Vars = Record<string, string>;

/** What a reference to a variable that has no value turns into. */
type OnUnset = (ref: VarRef) => string;

function resolveRef(ref: VarRef, vars: Vars, onUnset: OnUnset): string {
  const value = vars[ref.name];
  const isSet = value !== undefined;
  const hasText = isSet && value !== "";
  const argument = () => expand(ref.argument, vars, onUnset);
  switch (ref.operator) {
    case ":-":
      return hasText ? value : argument();
    case "-":
      return isSet ? value : argument();
    case ":+":
      return hasText ? argument() : "";
    case "+":
      return isSet ? argument() : "";
    case ":?":
      return hasText ? value : onUnset(ref);
    default:
      return isSet ? value : onUnset(ref);
  }
}

function expand(text: string, vars: Vars, onUnset: OnUnset): string {
  return parseVarSyntax(text)
    .map((piece) => (typeof piece === "string" ? piece : resolveRef(piece, vars, onUnset)))
    .join("");
}

/**
 * Resolve every reference in one string. Compose applies this to EVERY string
 * field (image, command, ports, env), not just env values.
 *
 * An unset `${VAR}` collapses to empty and is collected in `missing`. An unset
 * `$VAR` stays as written, where Compose would blank it: before `$VAR` was read
 * at all, it reached the container and its shell filled it in, and stacks
 * (some of our own templates) rely on that.
 */
export function interpolate(value: string, vars: Vars, missing?: Set<string>): string {
  return expand(value, vars, (ref) => {
    if (ref.bare) return ref.raw;
    missing?.add(ref.name);
    return "";
  });
}

/**
 * {@link interpolate} for a supporting file (`ComposeFile.interpolate`). Only
 * `${VAR}`: configuration files use `$name` for things of their own.
 */
export function interpolateFile(content: string, vars: Vars, missing?: Set<string>): string {
  return parseVarSyntax(content)
    .map((piece) => {
      if (typeof piece === "string") return piece;
      return piece.bare ? piece.raw : interpolate(piece.raw, vars, missing);
    })
    .join("");
}

/**
 * {@link interpolate} for a string the container's own shell also expands (a
 * healthcheck): a ref the bag cannot answer is left as written, because the
 * container's environment may well answer it.
 */
export function interpolateKnown(value: string, vars: Vars): string {
  return expand(value, vars, (ref) => ref.raw);
}

export function substituteComposeEnv(
  env: Record<string, string>,
  projectVars: Vars,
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
  projectVars: Vars,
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
  /** What applies without a value, or null when the file has no answer (a value
   *  is required). */
  default: string | null;
  /** Only ever written `$NAME`: without a value it stays as written, which may
   *  be meant for the container's shell, so nobody has to be asked for it. */
  bare: boolean;
}

/** Accumulates refs by name: a default, and a braced spelling, win over none. */
class RefCollector {
  readonly #found = new Map<string, ComposeVarRef>();
  /** Read only inside another ref's text (`${A:-${B}}`): never required. */
  readonly #nested = new Map<string, ComposeVarRef>();

  scan(value: string | null | undefined, opts: { nested?: boolean; required?: boolean } = {}) {
    for (const piece of parseVarSyntax(value ?? "")) {
      if (typeof piece === "string") continue;
      const { name, operator, argument } = piece;
      if (opts.nested) this.#nested.set(name, { name, default: "", bare: piece.bare });
      else this.#add(piece, opts.required ?? false);
      // An error text (`:?`) is prose; a default or a replacement may read
      // more variables.
      if (!operator.endsWith("?")) this.scan(argument, { nested: true });
    }
  }

  #add({ name, operator, argument, bare }: VarRef, required: boolean) {
    const fallback = operator.endsWith("-")
      ? interpolate(argument, {})
      : operator.endsWith("+")
        ? ""
        : null;
    const prev = this.#found.get(name);
    this.#found.set(name, {
      name,
      default: prev?.default ?? fallback,
      bare: bare && !required && (prev?.bare ?? true),
    });
  }

  refs(): ComposeVarRef[] {
    const nested = [...this.#nested.values()].filter((ref) => !this.#found.has(ref.name));
    return [...this.#found.values(), ...nested];
  }
}

/** The names of every variable `value` reads, in either spelling. */
export function varNamesIn(value: string): string[] {
  const found = new RefCollector();
  found.scan(value);
  return found.refs().map((ref) => ref.name);
}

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
  const found = new RefCollector();
  found.scan(content);
  return found.refs().filter((ref) => !ref.bare);
}

/**
 * Every variable a parsed compose file's string fields read (image, command,
 * entrypoint, env values, build args). The ones that are not `bare` drive the
 * wizard's "fill in these variables" step.
 */
export function collectVarRefs(parsed: {
  services: Array<{
    image: string | null;
    command: string[] | null;
    entrypoint: string[] | null;
    user?: string | null;
    env: Record<string, string>;
    build?: { args?: Record<string, string> } | null;
  }>;
}): ComposeVarRef[] {
  const found = new RefCollector();
  for (const svc of parsed.services) {
    // No shell ever reads an image name, so `app:$TAG` needs its value here.
    found.scan(svc.image, { required: true });
    found.scan(svc.user);
    svc.command?.forEach((part) => found.scan(part));
    svc.entrypoint?.forEach((part) => found.scan(part));
    Object.values(svc.env).forEach((value) => found.scan(value));
    Object.values(svc.build?.args ?? {}).forEach((value) => found.scan(value));
  }
  return found.refs();
}
