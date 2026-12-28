import { isJsonObject as isObj } from "@otterdeploy/shared/json";

/**
 * What a compose file asks for that the platform does not do.
 *
 * Everything the parser reads is listed here, and whatever else a file says is
 * reported. The other way round, a list of what is NOT supported, is how
 * `user:` went missing without a word: the container ran as the image's own
 * user, failed on a file it could not write, and nothing pointed at the key.
 *
 * PURE and browser-safe, like the parser.
 */
import type { Obj } from "./normalize";

/** Keys that are read; `true` for a value read (or safely ignored) whole. */
interface Shape {
  readonly [key: string]: true | Shape;
}

const SERVICE: Shape = {
  image: true,
  build: { context: true, dockerfile: true, args: true },
  command: true,
  entrypoint: true,
  user: true,
  environment: true,
  env_file: true,
  ports: true,
  volumes: true,
  healthcheck: {
    test: true,
    interval: true,
    timeout: true,
    retries: true,
    start_period: true,
    disable: true,
  },
  restart: true,
  stop_grace_period: true,
  stop_signal: true,
  deploy: {
    mode: true,
    replicas: true,
    resources: { limits: { cpus: true, memory: true } },
    restart_policy: { condition: true },
  },
  labels: true,
  extends: true,
  // Services find each other without it, as Compose's own network allows.
  expose: true,
  // Checked below: what matters is what they hold.
  networks: true,
  depends_on: true,
  // Have a warning of their own.
  profiles: true,
  hostname: true,
};

/** Compose's own defaults, or nothing at all: ignoring them changes nothing. */
function isWithoutEffect(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  return isObj(value) && Object.keys(value).length === 0;
}

/** Every path in `value` that `shape` does not know, outermost first. */
function unknownPaths(value: Obj, shape: Shape, prefix = ""): string[] {
  return Object.entries(value).flatMap(([key, child]) => {
    if (key.startsWith("x-") || isWithoutEffect(child)) return [];
    const known = Object.hasOwn(shape, key) ? shape[key] : undefined;
    if (known === undefined) return [`${prefix}${key}`];
    return known !== true && isObj(child) ? unknownPaths(child, known, `${prefix}${key}.`) : [];
  });
}

const quoted = (keys: readonly string[]) => keys.map((key) => `\`${key}\``).join(", ");

/** `networks: { front: { aliases: [web] } }`: every service of a project is on
 *  one network under its own name, whatever is asked for here. */
function networkOptions(networks: unknown): string[] {
  if (!isObj(networks)) return [];
  return Object.entries(networks).flatMap(([name, options]) =>
    isObj(options) ? unknownPaths(options, {}, `networks.${name}.`) : [],
  );
}

/** Waiting for a service to be healthy, or to have finished. */
function conditions(dependsOn: unknown): string[] {
  if (!isObj(dependsOn)) return [];
  return Object.entries(dependsOn).flatMap(([name, options]) =>
    isObj(options) && options.condition && options.condition !== "service_started" ? [name] : [],
  );
}

/** What one service (its `extends` resolved) asks for in vain. */
export function unsupportedInService(name: string, svc: Obj): string[] {
  const warnings: string[] = [];
  const mode = isObj(svc.deploy) ? svc.deploy.mode : undefined;
  const ignored = [
    ...unknownPaths(svc, SERVICE),
    ...networkOptions(svc.networks),
    ...(mode && mode !== "replicated" ? ["deploy.mode"] : []),
  ];
  if (ignored.length > 0) {
    warnings.push(`service "${name}": not supported and ignored: ${quoted(ignored)}`);
  }
  const limit = /^on-failure:\d+$/.exec(String(svc.restart))?.[0];
  if (limit)
    warnings.push(`service "${name}": the retry limit in \`restart: ${limit}\` is ignored`);
  // Not honoured on purpose: some apps (RabbitMQ) file their data under the
  // hostname, and a running one would start empty under a new name.
  if (svc.hostname) {
    warnings.push(
      `service "${name}": \`hostname\` is ignored. The container always has the name of its ` +
        "service here, also after a redeploy",
    );
  }
  const waitsFor = conditions(svc.depends_on);
  if (waitsFor.length > 0) {
    warnings.push(
      `service "${name}": does not wait for ${waitsFor.join(", ")}. All services start together, ` +
        "so the app has to retry until what it needs is there",
    );
  }
  return warnings;
}

const TOP_LEVEL = new Set(["name", "version", "services", "volumes", "networks"]);

/** What the file asks for outside its services. */
export function unsupportedTopLevel(doc: Obj): string[] {
  const warnings = Object.entries(doc).flatMap(([key, value]) =>
    TOP_LEVEL.has(key) || key.startsWith("x-") || isWithoutEffect(value)
      ? []
      : [`top-level \`${key}\` are not supported yet`],
  );
  for (const [name, options] of Object.entries(isObj(doc.volumes) ? doc.volumes : {})) {
    const ignored = isObj(options) ? unknownPaths(options, { labels: true }) : [];
    if (ignored.length === 0) continue;
    // The one that costs data: `external: true` names a volume that exists.
    warnings.push(
      `volume "${name}": ${quoted(ignored)} ignored. The stack gets a volume of its own, ` +
        "which starts empty",
    );
  }
  for (const [name, options] of Object.entries(isObj(doc.networks) ? doc.networks : {})) {
    const known = { labels: true, name: true, driver: true, attachable: true } as const;
    const ignored = isObj(options) ? unknownPaths(options, known) : [];
    if (ignored.length === 0) continue;
    warnings.push(
      `network "${name}": ${quoted(ignored)} ignored. All services of a project share one network`,
    );
  }
  return warnings;
}
