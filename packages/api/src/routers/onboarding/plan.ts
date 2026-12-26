/**
 * The guide's confirmed plan as a project manifest.
 *
 * Launch goes through the manifest pipeline rather than raw inserts, the same
 * way the Coolify import does: every creation rule (env encryption, database
 * provisioning, git build kick-off, the per-project apply queue) comes with it.
 * Validation, not construction, is the contract: a plan the manifest grammar
 * rejects fails here, before any project exists.
 */
import { Result } from "better-result";

import type { LaunchInput } from "./contract";

import {
  manifestSchema,
  type DatabaseManifest,
  type Manifest,
  type ServiceManifest,
} from "../../stack/manifest/schema";

type LaunchService = LaunchInput["services"][number];

/** Project slug from the name the guide proposes; zSlug wants 2 to 48 chars. */
export function toProjectSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length >= 2 ? slug : `project-${slug}`.replace(/-+$/, "").slice(0, 48);
}

function toServiceManifest(svc: LaunchService): ServiceManifest {
  const build =
    svc.builder === "dockerfile"
      ? {
          builder: "dockerfile" as const,
          dockerfilePath: svc.dockerfilePath,
          ...(svc.watchPatterns.length > 0 ? { watchPatterns: svc.watchPatterns } : {}),
        }
      : {
          builder: "auto" as const,
          ...(svc.watchPatterns.length > 0 ? { watchPatterns: svc.watchPatterns } : {}),
        };
  const secrets = svc.secrets.filter((key) => key in svc.env);
  return {
    source: "git",
    repo: svc.repo,
    ...(svc.branch ? { branch: svc.branch } : {}),
    ...(svc.sourceSubdir ? { sourceSubdir: svc.sourceSubdir } : {}),
    build,
    ...(svc.port !== null
      ? { ports: [{ container: svc.port, appProtocol: "http", primary: true }] }
      : {}),
    ...(Object.keys(svc.env).length > 0 ? { env: svc.env } : {}),
    ...(secrets.length > 0 ? { secrets } : {}),
  };
}

/** Build and validate the manifest launch applies. Names must be unique across
 *  services and databases; the grammar enforces it and so does this check, so
 *  the error names the clash instead of a schema path. */
export function buildLaunchManifest(slug: string, plan: LaunchInput): Result<Manifest, Error> {
  const taken = new Set<string>();
  for (const name of [...plan.services.map((s) => s.name), ...plan.databases.map((d) => d.name)]) {
    if (taken.has(name)) return Result.err(new Error(`Two resources are named "${name}".`));
    taken.add(name);
  }
  const services: Record<string, ServiceManifest> = {};
  for (const svc of plan.services) services[svc.name] = toServiceManifest(svc);
  const databases: Record<string, DatabaseManifest> = {};
  for (const database of plan.databases) databases[database.name] = { engine: database.engine };
  return Result.try({
    try: () => manifestSchema.parse({ project: slug, services, databases }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}
