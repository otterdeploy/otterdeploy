/** The confirmed plan launch sends. */
import type { EnvRow, ProposedService } from "./derive";
import type { GuideState } from "./state";
import type { LaunchPlan } from "./types";

import { proposeDatabases } from "./derive";

export const projectSlugOf = (name: string): string => {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length >= 2 ? slug : `project-${slug}`.replace(/-+$/, "");
};

export function defaultProjectName(state: GuideState): string {
  if (state.projectName) return state.projectName;
  const first = state.repoIds.map((id) => state.findings[id]).find((f) => f && !f.error);
  return first ? (first.fullName.split("/")[1] ?? first.fullName) : "my-project";
}

/** A random value for a generated secret: 64 url-safe characters. */
export function generateSecret(random: (bytes: Uint8Array) => Uint8Array): string {
  const bytes = random(new Uint8Array(48));
  let out = "";
  for (const b of bytes)
    out += "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[b % 64];
  return out;
}

interface ValueContext {
  state: GuideState;
  secrets: Readonly<Record<string, string>>;
  dbNames: ReadonlySet<string>;
  random: (bytes: Uint8Array) => Uint8Array;
}

/** One env row's launched value, and whether it is a secret; null leaves the
 *  key out (an open point, a dropped database, a value nobody supplied). */
function envValue(row: EnvRow, ctx: ValueContext): { value: string; secret: boolean } | null {
  const { state, secrets } = ctx;
  if (state.decisions[row.id] === "later") return null;
  const typed = state.envValues[row.id];
  const p = row.proposal;
  switch (p.kind) {
    case "database":
      if (typed !== undefined) return { value: typed, secret: false };
      return ctx.dbNames.has(p.engine) ? { value: p.value, secret: false } : null;
    case "generate":
      return { value: secrets[row.id] ?? generateSecret(ctx.random), secret: true };
    case "public-url":
    case "literal":
      return { value: typed ?? p.value, secret: false };
    case "secret":
      return secrets[row.id] ? { value: secrets[row.id] ?? "", secret: true } : null;
    case "value":
      return typed === undefined ? null : { value: typed, secret: false };
  }
}

/**
 * The plan launch sends. Rows deferred ("later") and secrets without a value
 * are left out of env; they stay open points on the project. `secrets` holds
 * the values typed into this browser session, keyed by row id.
 */
export function buildLaunchPlan(input: {
  state: GuideState;
  services: readonly ProposedService[];
  envRows: readonly EnvRow[];
  secrets: Readonly<Record<string, string>>;
  random: (bytes: Uint8Array) => Uint8Array;
}): LaunchPlan {
  const { state, envRows } = input;
  const databases = proposeDatabases(envRows, state);
  const ctx: ValueContext = {
    state,
    secrets: input.secrets,
    dbNames: new Set(databases.map((d) => d.name)),
    random: input.random,
  };
  return {
    projectName: defaultProjectName(state),
    databases,
    services: input.services
      .filter((s) => !state.dropped.includes(s.id))
      .map((svc) => {
        const env: Record<string, string> = {};
        const secretKeys: string[] = [];
        for (const row of envRows.filter((r) => r.serviceId === svc.id)) {
          const resolved = envValue(row, ctx);
          if (!resolved) continue;
          env[row.key] = resolved.value;
          if (resolved.secret) secretKeys.push(row.key);
        }
        return {
          name: svc.name,
          repo: svc.repo,
          branch: svc.branch,
          sourceSubdir: svc.path === "" ? null : svc.path,
          builder: svc.builder,
          dockerfilePath: null,
          port: svc.port,
          watchPatterns: svc.watchPatterns,
          env,
          secrets: secretKeys,
        };
      }),
  };
}
