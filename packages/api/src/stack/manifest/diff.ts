/**
 * Plan-only diff between a resolved manifest and the project's current
 * resource state. Pure function: does not write.
 *
 * The reconciler in Phase 4b/c will execute these change items; for
 * Phase 4a the same routine powers `manifest.diff` so users get a
 * truthful preview before committing to apply.
 */

import type { BuildConfig } from "@otterdeploy/shared/build-config";
import type { ComposeServiceSummary } from "@otterdeploy/shared/compose";
import type { DatabaseEngine } from "@otterdeploy/shared/database-engines";
import type { JsonValue } from "@otterdeploy/shared/json";

import type { NetbirdNetwork } from "./network";
import type { Manifest, ServiceManifest, ComposeManifest } from "./schema";

import { diffDatabase } from "./diff-database";
import {
  changedPrivateChildren,
  diffEnv,
  diffServiceFields,
  summarizeCompose,
  summarizeDatabase,
  summarizeService,
} from "./diff-helpers";
import { type FieldChanges } from "./diff-source";

export type ChangeKind = "create" | "update" | "delete" | "no-op";
export type ChangeResource = "service" | "database" | "env" | "compose";

/**
 * Payload attached to a diff entry: summary fields on creates, a `fields`
 * map on updates, env metadata on env changes. JSON-shaped. The diff rides
 * oRPC to the web's pending-changes UI, which should converge on this type
 * rather than respelling it. `FieldChanges` and `ComposeServiceSummary[]`
 * (compose creates enriched by router-manifest.ts) join the index explicitly
 * because their members are interfaces without the implicit index signature
 * `JsonValue` needs, even though both are plain JSON on the wire.
 */
export interface ChangeDetails {
  [key: string]: JsonValue | FieldChanges | ComposeServiceSummary[] | undefined;
}

export interface Change {
  kind: ChangeKind;
  resource: ChangeResource;
  name: string;
  details?: ChangeDetails;
}

// ── Current-state view ─────────────────────────────────────────────────
//
// Shape the caller is responsible for materializing from DB rows. Keeping
// the diff function pure makes it trivially testable; the DB-loading
// adapter sits in `routers/project/manifest.ts`.

// A type alias (not an interface) on purpose: aliases get an implicit index
// signature, so `CurrentServicePort[]` assigns to `JsonValue` and port diffs
// can ride a `FieldChange` without casting.
// oxlint-disable-next-line typescript/consistent-type-definitions
export type CurrentServicePort = {
  containerPort: number;
  protocol: "tcp" | "udp";
  appProtocol: "http" | "tcp";
  isPrimary: boolean;
  name?: string;
};

export interface CurrentService {
  name: string;
  source: "image" | "git" | "upload";
  image: string | null;
  sourceSubdir: string | null;
  // Current git binding as a portable `owner/repo` string (resolved from the
  // service row's gitRepoId → git_repo.fullName in manifest-state.ts) + branch,
  // so the pure diff can compare against the manifest's portable `repo`/`branch`
  // without a DB lookup. Null when the service isn't git-bound.
  repo: string | null;
  branch: string | null;
  imageRepository: string | null;
  replicas: number;
  command: string[] | null;
  entrypoint: string[] | null;
  ports: CurrentServicePort[];
  env: Record<string, string>;
  /** Per-key `serviceEnvVar.source`. The delete side of the env diff reads it:
   *  a key the manifest did not write is not the manifest's to prune
   *  (od-y64.8). Optional so a caller that has not loaded it keeps the old
   *  behaviour rather than silently pruning nothing. */
  envSource?: Record<string, string | undefined>;
  publicEnabled: boolean;
  /** Live public domains (its proxy routes). Optional so a caller that has not
   *  loaded them diffs no domains rather than staging every declared one. */
  domains?: string[];
  network?: NetbirdNetwork;
  // Per-service PR-preview opt-in (serviceResource.previewsEnabled). Diffed
  // only when the manifest declares `previews`: see diffGitBinding.
  previewsEnabled: boolean;
  // New manifest-tracked fields. Null/undefined means "not set on the
  // current resource"; diff treats them like any other field.
  preDeploy: string[] | null;
  postDeploy: string[] | null;
  buildConfig: BuildConfig | null;
  restartCondition: "none" | "on-failure" | "any";
  restartMaxAttempts: number | null;
  restartDelayMs: number;
  restartWindowMs: number | null;
  /** CPU cores, as stored (the column keeps 2 decimals). */
  cpuLimit: number | null;
  memoryLimitMb: number | null;
  cpuReservation: number | null;
  memoryReservationMb: number | null;
  diskLimitMb: number | null;
  swapLimitMb: number | null;
  pidsLimit: number | null;
  /** The stored healthcheck, null when none is set. Optional so a caller that
   *  has not loaded it reads as "none set". */
  healthcheck?: CurrentHealthcheck | null;
}

// Type alias, not interface: rides a FieldChange (JSON-shaped) as-is.
// oxlint-disable-next-line typescript/consistent-type-definitions
export type CurrentHealthcheck = {
  cmd: string[];
  intervalMs: number | null;
  timeoutMs: number | null;
  retries: number | null;
  startMs: number | null;
};

export interface CurrentDatabase {
  name: string;
  engine: DatabaseEngine;
  publicEnabled: boolean;
  // PR-preview branching opt-in (databaseResource.previewBranching). Diffed
  // only when the manifest declares `previews`: same convention as services.
  previewBranching: boolean;
  extraEnv: Record<string, string>;
  /** Name of the server this database lives inside, or null when it has a
   *  container of its own. Carried so a manifest that declares `host` diffs
   *  as a no-op once applied, instead of restaging the same change forever. */
  host: string | null;
  /** Name of the machine this database is pinned to, or null when it is not
   *  pinned. Always null for a hosted database, which has no pin. */
  server: string | null;
}

/**
 * The stack's identity and its managed private endpoints. The stack's
 * contents and ordinary service settings stay owned by the live stack.
 */
export interface CurrentCompose {
  name: string;
  networks?: Record<string, NetbirdNetwork>;
}

export interface CurrentState {
  services: Record<string, CurrentService>;
  databases: Record<string, CurrentDatabase>;
  composes: Record<string, CurrentCompose>;
}

// ── Diff entry point ───────────────────────────────────────────────────

export interface DiffOptions {
  /**
   * Resolve `${database:…}` / `${service:…}` refs in declared env values the
   * same way apply's write path will (null = unresolvable). Apply stores the
   * RESOLVED value in the env rows, so without this a declared ref never
   * text-matches its row: a phantom "update" that survived every apply.
   */
  resolveEnvValue?: (raw: string) => string | null;
  /**
   * The last successfully-applied snapshot, which is what makes a DELETE
   * legible. Omitted (or null) means "never applied", so nothing is deletable
   * and every live resource reads as unmanaged. See `isDeletable`.
   */
  applied?: Manifest | null;
}

/**
 * Whether a resource missing from the manifest is a DELETION or merely
 * UNMANAGED. The whole safety of the delete path is this question.
 *
 * Absent from the manifest is not the same as "the operator removed it". A
 * resource also goes missing when its entry was never written (created through
 * the wizard, or through a path that predates the manifest) or when it was
 * dropped by something other than an edit: `snapshotAfterApply` correctly
 * removes a SKIPPED create from the snapshot, and a later discard-all rewrites
 * the manifest to that snapshot, so a live, running resource can lose its
 * entry without anybody touching it (od-4x2k).
 *
 * Emitting a delete from that state is the worst failure this file can
 * produce: it presents destruction of a running service as an ordinary pending
 * change, and the operator has no way to tell it apart from one they authored.
 *
 * So a delete requires POSITIVE evidence that the manifest owned the resource
 * and no longer does: it must appear in the applied snapshot. Absent from both
 * the manifest and the snapshot means the manifest never claimed it, and the
 * honest reading is "not mine to delete".
 *
 * This is the rule `diffComposes` has always applied (see its note on
 * pre-manifest stacks reading as "pending delete"); services and databases
 * simply never got it.
 */
function wasDeclaredBefore(
  applied: Manifest | null | undefined,
  section: "services" | "databases",
  name: string,
): boolean {
  return applied?.[section]?.[name] !== undefined;
}

/**
 * A declared env map, normalized for the declared-only convention: `undefined`
 * OR an empty `{}` both mean "live-managed". The env editor owns the keys and
 * the diff/apply must not touch them. Nobody writes `env: {}` to mean "wipe
 * everything"; historically it just marked "no env declared at create time",
 * and treating it as authoritative staged a delete for every live-added var.
 */
export function declaredEnvOf(
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  return env !== undefined && Object.keys(env).length > 0 ? env : undefined;
}

export function diffManifest(
  manifest: Manifest,
  current: CurrentState,
  opts: DiffOptions = {},
): Change[] {
  const changes: Change[] = [];

  diffNamedMap({
    desired: manifest.services,
    current: current.services,
    kind: "service",
    cmp: (name, desired, existing) => diffService(name, desired, existing, opts),
    create: (name, desired) => ({
      kind: "create",
      resource: "service",
      name,
      details: { source: desired.source, ...summarizeService(desired) },
    }),
    ownedBefore: (name) => wasDeclaredBefore(opts.applied, "services", name),
  }).forEach((c) => changes.push(c));

  diffNamedMap({
    desired: manifest.databases,
    current: current.databases,
    kind: "database",
    cmp: (name, desired, existing) => diffDatabase(name, desired, existing, opts),
    create: (name, desired) => ({
      kind: "create",
      resource: "database",
      name,
      details: { engine: desired.engine, ...summarizeDatabase(desired) },
    }),
    ownedBefore: (name) => wasDeclaredBefore(opts.applied, "databases", name),
  }).forEach((c) => changes.push(c));

  diffComposes(manifest.composes, current.composes).forEach((c) => changes.push(c));

  return changes;
}

// ── Compose diff (create and private access) ─────────────────────────────────────────
//
// Compose stacks are diffed at a deliberately coarse granularity: a stack
// declared in the manifest but absent from current state is a `create`.
// Only private endpoint declarations update an existing stack.
//
//   - The stack's `${VAR}` values and per-service env become
//     editable, real resources only AFTER the first deploy (each compose
//     service materializes as its own service_resource). Editing the file
//     itself rides the stack's own redeploy, not the manifest, so the diff
//     only updates explicit private bindings, never the stack contents.
//   - No DELETE. Stacks created before compose joined the manifest live in
//     current state but not in any saved manifest; emitting deletes for them
//     would show every pre-existing stack as "pending delete". Deletion stays
//     on the stack node's own delete action.
function diffComposes(
  desired: Record<string, ComposeManifest>,
  current: Record<string, CurrentCompose>,
): Change[] {
  const out: Change[] = [];
  for (const [name, spec] of Object.entries(desired)) {
    if (current[name]) {
      const changed = changedPrivateChildren(spec, current[name].networks);
      out.push(
        changed.length
          ? {
              kind: "update",
              resource: "compose",
              name,
              details: { networks: Object.fromEntries(changed) },
            }
          : { kind: "no-op", resource: "compose", name },
      );
      continue;
    }
    out.push({
      kind: "create",
      resource: "compose",
      name,
      details: { source: spec.source, ...summarizeCompose(spec) },
    });
  }
  return out;
}

// ── Generic resource-map diff (services + databases share this) ────────

interface DiffMapArgs<TDesired, TCurrent> {
  desired: Record<string, TDesired>;
  current: Record<string, TCurrent>;
  kind: ChangeResource;
  cmp: (name: string, desired: TDesired, current: TCurrent) => Change[];
  create: (name: string, desired: TDesired) => Change;
  /** True when the applied snapshot declared this name: see `wasDeclaredBefore`. */
  ownedBefore: (name: string) => boolean;
}

function diffNamedMap<TDesired, TCurrent>({
  desired,
  current,
  kind,
  cmp,
  create,
  ownedBefore,
}: DiffMapArgs<TDesired, TCurrent>): Change[] {
  const out: Change[] = [];
  for (const [name, value] of Object.entries(desired)) {
    const existing = current[name];
    if (!existing) {
      out.push(create(name, value));
      continue;
    }
    out.push(...cmp(name, value, existing));
  }
  for (const name of Object.keys(current)) {
    if (name in desired) continue;
    // Missing from the manifest is only a deletion if the manifest owned it.
    // Otherwise the resource is unmanaged and stays untouched: a no-op keeps
    // it visible in the diff without ever staging its destruction.
    out.push(
      ownedBefore(name)
        ? { kind: "delete", resource: kind, name }
        : { kind: "no-op", resource: kind, name },
    );
  }
  return out;
}

// ── Service diff ───────────────────────────────────────────────────────

function diffService(
  name: string,
  desired: ServiceManifest,
  current: CurrentService,
  opts: DiffOptions,
): Change[] {
  // Discriminator change → represent as delete+create. The reconciler will
  // execute them in that order to avoid a hybrid intermediate state.
  if (desired.source !== current.source) {
    return [
      { kind: "delete", resource: "service", name, details: { reason: "source-changed" } },
      {
        kind: "create",
        resource: "service",
        name,
        details: { source: desired.source, ...summarizeService(desired) },
      },
    ];
  }

  const fieldChanges = diffServiceFields(desired, current);

  // Declared-only, same convention as database extraEnv: an absent (or empty)
  // env map means the live env editor owns the keys. Diffing it as `{}` staged
  // a phantom delete for EVERY live-added var. For a service whose vars were
  // set post-create, that was the entire env, pending forever.
  const declaredEnv = declaredEnvOf(desired.env);
  const envChanges =
    declaredEnv === undefined ? [] : diffEnv(declaredEnv, current.env, opts.resolveEnvValue);
  const out: Change[] = [];

  if (Object.keys(fieldChanges).length > 0) {
    out.push({ kind: "update", resource: "service", name, details: { fields: fieldChanges } });
  }

  for (const change of envChanges) {
    out.push({
      kind: change.action,
      resource: "env",
      name: `${name}.${change.key}`,
      // parent/key let the UI attach the env row to the owning resource
      // without re-parsing the dotted name (keys may themselves contain dots);
      // owner lets the reconciler group env changes under their resource.
      details: { ...change.details, parent: "service", key: change.key, owner: name },
    });
  }

  if (out.length === 0) {
    out.push({ kind: "no-op", resource: "service", name });
  }
  return out;
}
