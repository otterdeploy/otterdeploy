import { describe, expect, it } from "vite-plus/test";

import { diffManifest, type CurrentState } from "../diff";
import { manifestSchema, type Manifest } from "../schema";

const empty: CurrentState = { services: {}, databases: {}, composes: {} };

function manifest(input: unknown): Manifest {
  return manifestSchema.parse(input);
}

describe("diffManifest", () => {
  it("plans creates for every resource against an empty project", () => {
    const m = manifest({
      project: "acme-api",
      services: {
        web: { source: "image", image: "ghcr.io/acme/api:1.0.0" },
      },
      databases: {
        primary: { engine: "postgres", version: "16" },
      },
    });
    const changes = diffManifest(m, empty);
    expect(changes).toEqual([
      {
        kind: "create",
        resource: "service",
        name: "web",
        details: { source: "image", replicas: 1, image: "ghcr.io/acme/api:1.0.0" },
      },
      {
        kind: "create",
        resource: "database",
        name: "primary",
        details: { engine: "postgres", version: "16" },
      },
    ]);
  });

  it("plans a delete only when the applied snapshot owned the resource", () => {
    const m = manifest({ project: "acme-api" });
    const current: CurrentState = {
      services: {
        old: {
          name: "old",
          source: "image",
          image: "x",
          sourceSubdir: null,
          repo: null,
          branch: null,
          imageRepository: null,
          replicas: 1,
          command: null,
          entrypoint: null,
          ports: [],
          env: {},
          publicEnabled: false,
          previewsEnabled: false,
          preDeploy: null,
          postDeploy: null,
          buildConfig: null,
          restartCondition: "on-failure",
          restartMaxAttempts: null,
          restartDelayMs: 5000,
          restartWindowMs: null,
          cpuLimit: null,
          memoryLimitMb: null,
          cpuReservation: null,
          memoryReservationMb: null,
          diskLimitMb: null,
          swapLimitMb: null,
          pidsLimit: null,
        },
      },
      databases: {},
      composes: {},
    };
    // Owned: the snapshot declared `old`, the manifest no longer does, so the
    // operator removed it. That is a real deletion.
    const applied = manifest({
      project: "acme-api",
      services: { old: { source: "image", image: "x" } },
    });
    expect(diffManifest(m, current, { applied })).toEqual([
      { kind: "delete", resource: "service", name: "old" },
    ]);
  });

  it("refuses to stage a delete for a resource the manifest never owned", () => {
    // od-4x2k, the P0 from the Praxly deploy. A running service can go missing
    // from the manifest without anybody editing it: created through the wizard,
    // or dropped from the applied snapshot because its create was SKIPPED and a
    // later discard-all rewrote the manifest to that snapshot. Emitting a delete
    // there presents destruction of a live service as a routine pending change.
    const m = manifest({ project: "acme-api" });
    const current: CurrentState = {
      services: {
        old: {
          name: "old",
          source: "image",
          image: "x",
          sourceSubdir: null,
          repo: null,
          branch: null,
          imageRepository: null,
          replicas: 1,
          command: null,
          entrypoint: null,
          ports: [],
          env: {},
          publicEnabled: false,
          previewsEnabled: false,
          preDeploy: null,
          postDeploy: null,
          buildConfig: null,
          restartCondition: "on-failure",
          restartMaxAttempts: null,
          restartDelayMs: 5000,
          restartWindowMs: null,
          cpuLimit: null,
          memoryLimitMb: null,
          cpuReservation: null,
          memoryReservationMb: null,
          diskLimitMb: null,
          swapLimitMb: null,
          pidsLimit: null,
        },
      },
      databases: {},
      composes: {},
    };

    // No snapshot at all: nothing has ever been applied, so nothing is ours.
    expect(diffManifest(m, current)).toEqual([{ kind: "no-op", resource: "service", name: "old" }]);

    // A snapshot that simply doesn't mention it reads the same way.
    const applied = manifest({ project: "acme-api" });
    expect(diffManifest(m, current, { applied })).toEqual([
      { kind: "no-op", resource: "service", name: "old" },
    ]);
  });

  it("emits no-op when manifest and current are equivalent", () => {
    const m = manifest({
      project: "acme-api",
      services: {
        web: { source: "image", image: "ghcr.io/acme/api:1.0.0", replicas: 2 },
      },
    });
    const current: CurrentState = {
      services: {
        web: {
          name: "web",
          source: "image",
          image: "ghcr.io/acme/api:1.0.0",
          sourceSubdir: null,
          repo: null,
          branch: null,
          imageRepository: null,
          replicas: 2,
          command: null,
          entrypoint: null,
          ports: [],
          env: {},
          publicEnabled: false,
          previewsEnabled: false,
          preDeploy: null,
          postDeploy: null,
          buildConfig: null,
          restartCondition: "on-failure",
          restartMaxAttempts: null,
          restartDelayMs: 5000,
          restartWindowMs: null,
          cpuLimit: null,
          memoryLimitMb: null,
          cpuReservation: null,
          memoryReservationMb: null,
          diskLimitMb: null,
          swapLimitMb: null,
          pidsLimit: null,
        },
      },
      databases: {},
      composes: {},
    };
    expect(diffManifest(m, current)).toEqual([{ kind: "no-op", resource: "service", name: "web" }]);
  });

  it("plans update for image change and env diff", () => {
    const m = manifest({
      project: "acme-api",
      services: {
        web: {
          source: "image",
          image: "ghcr.io/acme/api:2.0.0",
          replicas: 1,
          env: { LOG_LEVEL: "warn", DATABASE_URL: "${secret}" },
        },
      },
    });
    const current: CurrentState = {
      services: {
        web: {
          name: "web",
          source: "image",
          image: "ghcr.io/acme/api:1.0.0",
          sourceSubdir: null,
          repo: null,
          branch: null,
          imageRepository: null,
          replicas: 1,
          command: null,
          entrypoint: null,
          ports: [],
          env: { LOG_LEVEL: "info", DEPRECATED: "x" },
          publicEnabled: false,
          previewsEnabled: false,
          preDeploy: null,
          postDeploy: null,
          buildConfig: null,
          restartCondition: "on-failure",
          restartMaxAttempts: null,
          restartDelayMs: 5000,
          restartWindowMs: null,
          cpuLimit: null,
          memoryLimitMb: null,
          cpuReservation: null,
          memoryReservationMb: null,
          diskLimitMb: null,
          swapLimitMb: null,
          pidsLimit: null,
        },
      },
      databases: {},
      composes: {},
    };
    const changes = diffManifest(m, current);
    expect(changes).toContainEqual({
      kind: "update",
      resource: "service",
      name: "web",
      details: {
        fields: {
          image: { from: "ghcr.io/acme/api:1.0.0", to: "ghcr.io/acme/api:2.0.0" },
        },
      },
    });
    expect(changes).toContainEqual({
      kind: "update",
      resource: "env",
      name: "web.LOG_LEVEL",
      details: { from: "info", to: "warn", parent: "service", key: "LOG_LEVEL", owner: "web" },
    });
    // ${secret} declared but missing server-side → create with a note
    expect(changes).toContainEqual({
      kind: "create",
      resource: "env",
      name: "web.DATABASE_URL",
      details: {
        secret: true,
        note: expect.stringContaining("declared as ${secret}"),
        parent: "service",
        key: "DATABASE_URL",
        owner: "web",
      },
    });
    // unmanaged DEPRECATED key should be planned for deletion
    expect(changes).toContainEqual({
      kind: "delete",
      resource: "env",
      name: "web.DEPRECATED",
      details: { parent: "service", key: "DEPRECATED", owner: "web" },
    });
  });

  it("plans a create for a compose stack absent from current state", () => {
    const m = manifest({
      project: "acme-api",
      composes: {
        web: {
          source: "inline",
          content: "services:\n  app:\n    image: nginx\n",
          exposed: [{ service: "app", port: 80 }],
        },
      },
    });
    expect(diffManifest(m, empty)).toEqual([
      {
        kind: "create",
        resource: "compose",
        name: "web",
        details: { source: "inline", exposed: ["app:80"] },
      },
    ]);
  });

  it("emits no-op for a compose stack that already exists; never a delete", () => {
    const m = manifest({ project: "acme-api" });
    const current: CurrentState = {
      services: {},
      databases: {},
      composes: { web: { name: "web" } },
    };
    // Stack exists in current but not the manifest → intentionally NO change
    // (deletion stays on the stack's own action, not the manifest diff).
    expect(diffManifest(m, current)).toEqual([]);
  });

  it("round-trip: a fully-applied manifest diffs to only no-ops", () => {
    // THE invariant behind the draft panel: right after an Apply, the diff
    // must be empty. Any field whose diff/apply semantics disagree (e.g. an
    // absent key defaulted on one side but not the other) breaks this.
    const m = manifest({
      project: "acme-api",
      services: {
        web: { source: "image", image: "ghcr.io/acme/api:1.0.0", replicas: 2, env: { A: "1" } },
      },
      databases: {
        primary: { engine: "postgres", publicEnabled: true, extraEnv: { B: "2" } },
      },
    });
    const current: CurrentState = {
      services: {
        web: {
          name: "web",
          source: "image",
          image: "ghcr.io/acme/api:1.0.0",
          sourceSubdir: null,
          repo: null,
          branch: null,
          imageRepository: null,
          replicas: 2,
          command: null,
          entrypoint: null,
          ports: [],
          env: { A: "1" },
          publicEnabled: false,
          previewsEnabled: false,
          preDeploy: null,
          postDeploy: null,
          buildConfig: null,
          restartCondition: "on-failure",
          restartMaxAttempts: null,
          restartDelayMs: 5000,
          restartWindowMs: null,
          cpuLimit: null,
          memoryLimitMb: null,
          cpuReservation: null,
          memoryReservationMb: null,
          diskLimitMb: null,
          swapLimitMb: null,
          pidsLimit: null,
        },
      },
      databases: {
        primary: {
          name: "primary",
          engine: "postgres",
          publicEnabled: true,
          previewBranching: false,
          extraEnv: { B: "2" },
          host: null,
          server: null,
        },
      },
      composes: {},
    };
    const changes = diffManifest(m, current);
    expect(changes.filter((c) => c.kind !== "no-op")).toEqual([]);
  });

  it("represents discriminator change as delete + create", () => {
    const m = manifest({
      project: "acme-api",
      services: {
        web: { source: "git", sourceSubdir: "apps/web" },
      },
    });
    const current: CurrentState = {
      services: {
        web: {
          name: "web",
          source: "image",
          image: "ghcr.io/acme/api:1.0.0",
          sourceSubdir: null,
          repo: null,
          branch: null,
          imageRepository: null,
          replicas: 1,
          command: null,
          entrypoint: null,
          ports: [],
          env: {},
          publicEnabled: false,
          previewsEnabled: false,
          preDeploy: null,
          postDeploy: null,
          buildConfig: null,
          restartCondition: "on-failure",
          restartMaxAttempts: null,
          restartDelayMs: 5000,
          restartWindowMs: null,
          cpuLimit: null,
          memoryLimitMb: null,
          cpuReservation: null,
          memoryReservationMb: null,
          diskLimitMb: null,
          swapLimitMb: null,
          pidsLimit: null,
        },
      },
      databases: {},
      composes: {},
    };
    const changes = diffManifest(m, current);
    expect(changes[0]).toMatchObject({ kind: "delete", resource: "service", name: "web" });
    expect(changes[1]).toMatchObject({ kind: "create", resource: "service", name: "web" });
  });
});

// Fields the manifest manages only when it DECLARES them. An omitted key
// means "the live editor owns this". The diff must never manufacture a
// change from an absent key. Regression suite for the phantom-revert bug:
// a live public-toggle (or live env edit) used to be staged as an update /
// delete seconds later and REVERTED by the next Apply.
describe("diffDatabase declared-only fields", () => {
  function currentDb(over: Partial<CurrentState["databases"][string]> = {}) {
    return {
      databases: {
        primary: {
          name: "primary",
          engine: "postgres" as const,
          publicEnabled: false,
          previewBranching: false,
          extraEnv: {},
          host: null,
          server: null,
          ...over,
        },
      },
      services: {},
      composes: {},
    } satisfies CurrentState;
  }

  it("absent publicEnabled never diffs a live toggle", () => {
    const m = manifest({ project: "acme-api", databases: { primary: { engine: "postgres" } } });
    expect(diffManifest(m, currentDb({ publicEnabled: true }))).toEqual([
      { kind: "no-op", resource: "database", name: "primary" },
    ]);
  });

  it("absent extraEnv never stages deletes of live-added keys", () => {
    const m = manifest({ project: "acme-api", databases: { primary: { engine: "postgres" } } });
    expect(diffManifest(m, currentDb({ extraEnv: { SHARED_BUFFERS: "256MB" } }))).toEqual([
      { kind: "no-op", resource: "database", name: "primary" },
    ]);
  });

  it("declared publicEnabled equal to live state is a no-op", () => {
    const m = manifest({
      project: "acme-api",
      databases: { primary: { engine: "postgres", publicEnabled: true } },
    });
    expect(diffManifest(m, currentDb({ publicEnabled: true }))).toEqual([
      { kind: "no-op", resource: "database", name: "primary" },
    ]);
  });

  it("declared publicEnabled that differs stages an update", () => {
    const m = manifest({
      project: "acme-api",
      databases: { primary: { engine: "postgres", publicEnabled: false } },
    });
    expect(diffManifest(m, currentDb({ publicEnabled: true }))).toEqual([
      {
        kind: "update",
        resource: "database",
        name: "primary",
        details: { fields: { publicEnabled: { from: true, to: false } } },
      },
    ]);
  });

  it("declared extraEnv that differs stages env changes (including deletes)", () => {
    const m = manifest({
      project: "acme-api",
      databases: { primary: { engine: "postgres", extraEnv: { KEEP: "1" } } },
    });
    const changes = diffManifest(m, currentDb({ extraEnv: { KEEP: "1", DROP: "x" } }));
    expect(changes).toContainEqual({
      kind: "delete",
      resource: "env",
      name: "primary.DROP",
      details: { parent: "database", key: "DROP", owner: "primary" },
    });
  });
});

// ── Declared-only convention: live-managed service fields/env ──────────────
//
// A field or env map the manifest OMITS is live-managed. The panels/env
// editor own it and the diff must not stage phantom changes for it. These
// are regressions from the "un-appliable diff" class: the diff staged
// changes apply's patch builders never carried, so the pending bar showed
// (and re-showed) work that could never complete.
describe("declared-only service fields and env", () => {
  function liveService(over: Partial<CurrentState["services"][string]> = {}): CurrentState {
    return {
      services: {
        web: {
          name: "web",
          source: "image",
          image: "ghcr.io/acme/api:1.0.0",
          sourceSubdir: null,
          repo: null,
          branch: null,
          imageRepository: null,
          replicas: 1,
          command: null,
          entrypoint: null,
          ports: [],
          env: {},
          publicEnabled: false,
          previewsEnabled: false,
          preDeploy: null,
          postDeploy: null,
          buildConfig: null,
          restartCondition: "on-failure",
          restartMaxAttempts: null,
          restartDelayMs: 5000,
          restartWindowMs: null,
          cpuLimit: null,
          memoryLimitMb: null,
          cpuReservation: null,
          memoryReservationMb: null,
          diskLimitMb: null,
          swapLimitMb: null,
          pidsLimit: null,
          ...over,
        },
      },
      databases: {},
      composes: {},
    };
  }

  const bare = manifest({
    project: "acme-api",
    services: { web: { source: "image", image: "ghcr.io/acme/api:1.0.0" } },
  });

  it("stages no env deletes when the manifest omits env (live-managed vars)", () => {
    const changes = diffManifest(
      bare,
      liveService({ env: { DATABASE_URL: "x", RESEND_API_KEY: "y" } }),
    );
    expect(changes).toEqual([{ kind: "no-op", resource: "service", name: "web" }]);
  });

  it("treats an empty declared env map ({}) as live-managed too", () => {
    const m = manifest({
      project: "acme-api",
      services: { web: { source: "image", image: "ghcr.io/acme/api:1.0.0", env: {} } },
    });
    const changes = diffManifest(m, liveService({ env: { LIVE_ADDED: "x" } }));
    expect(changes).toEqual([{ kind: "no-op", resource: "service", name: "web" }]);
  });

  it("skips live-managed scalar fields the manifest omits", () => {
    const changes = diffManifest(
      bare,
      liveService({
        replicas: 3,
        command: ["bun", "start"],
        entrypoint: ["/entry.sh"],
        ports: [{ containerPort: 3000, protocol: "tcp", appProtocol: "http", isPrimary: true }],
        preDeploy: ["bun run migrate"],
        postDeploy: ["bun run seed"],
        restartWindowMs: 60_000,
        diskLimitMb: 1024,
        swapLimitMb: 512,
        pidsLimit: 100,
        sourceSubdir: "apps/web",
      }),
    );
    expect(changes).toEqual([{ kind: "no-op", resource: "service", name: "web" }]);
  });

  it("still diffs fields the manifest declares", () => {
    const m = manifest({
      project: "acme-api",
      services: { web: { source: "image", image: "ghcr.io/acme/api:1.0.0", replicas: 1 } },
    });
    const changes = diffManifest(m, liveService({ replicas: 3 }));
    expect(changes).toEqual([
      {
        kind: "update",
        resource: "service",
        name: "web",
        details: { fields: { replicas: { from: 3, to: 1 } } },
      },
    ]);
  });

  it("resolves declared env refs before comparing (no phantom update)", () => {
    const m = manifest({
      project: "acme-api",
      services: {
        web: {
          source: "image",
          image: "ghcr.io/acme/api:1.0.0",
          env: { DATABASE_URL: "${database:primary.url}" },
        },
      },
      databases: { primary: { engine: "postgres" } },
    });
    const current = liveService({ env: { DATABASE_URL: "postgres://real-url" } });
    current.databases = {
      primary: {
        name: "primary",
        engine: "postgres",
        publicEnabled: false,
        previewBranching: false,
        extraEnv: {},
        host: null,
        server: null,
      },
    };
    // Apply stores the RESOLVED value. The resolver makes the diff compare
    // what apply would write, so a satisfied ref is a no-op…
    const resolveEnvValue = (raw: string) =>
      raw === "${database:primary.url}" ? "postgres://real-url" : null;
    expect(diffManifest(m, current, { resolveEnvValue })).toEqual([
      { kind: "no-op", resource: "service", name: "web" },
      { kind: "no-op", resource: "database", name: "primary" },
    ]);
    // …and a ref whose target changed stages a real update.
    const changed = (raw: string) =>
      raw === "${database:primary.url}" ? "postgres://other-url" : null;
    expect(diffManifest(m, current, { resolveEnvValue: changed })).toContainEqual({
      kind: "update",
      resource: "env",
      name: "web.DATABASE_URL",
      details: {
        from: "postgres://real-url",
        to: "${database:primary.url}",
        parent: "service",
        key: "DATABASE_URL",
        owner: "web",
      },
    });
  });
});

/**
 * Where a database LIVES is create-time only.
 *
 * Re-homing one means copying its data between servers and cutting over every
 * consumer's connection string, so the diff's job here is to make the drift
 * visible (staged as a field change) while apply refuses it. The failure this
 * guards against is the opposite of a phantom change: a manifest that declares
 * the server a database is ALREADY on must diff as a no-op, or every apply
 * restages the same move forever.
 */
describe("diffDatabase host placement", () => {
  const current = (host: string | null): CurrentState => ({
    services: {},
    composes: {},
    databases: {
      blog: {
        name: "blog",
        engine: "postgres" as const,
        publicEnabled: false,
        previewBranching: false,
        extraEnv: {},
        host,
        server: null,
      },
    },
  });

  const declared = (host?: string) =>
    manifest({
      project: "acme",
      services: {},
      databases: { blog: { engine: "postgres", ...(host ? { host } : {}) } },
    });

  it("is a no-op once the database already lives on the declared server", () => {
    const changes = diffManifest(declared("pg"), current("pg"));
    expect(changes).toEqual([{ kind: "no-op", resource: "database", name: "blog" }]);
  });

  it("stages the move when the manifest names a different server", () => {
    const changes = diffManifest(declared("pg-2"), current("pg"));
    expect(changes).toEqual([
      {
        kind: "update",
        resource: "database",
        name: "blog",
        details: { fields: { host: { from: "pg", to: "pg-2" } } },
      },
    ]);
  });

  it("stages the move off a dedicated container onto a server", () => {
    const changes = diffManifest(declared("pg"), current(null));
    expect(changes).toEqual([
      {
        kind: "update",
        resource: "database",
        name: "blog",
        details: { fields: { host: { from: null, to: "pg" } } },
      },
    ]);
  });

  it("an omitted host leaves a hosted database alone, like every other declared-only field", () => {
    // The phantom-revert rule: absent means "not manifest-managed", never
    // "move it back onto its own container".
    const changes = diffManifest(declared(), current("pg"));
    expect(changes).toEqual([{ kind: "no-op", resource: "database", name: "blog" }]);
  });
});

/**
 * `server` pins a resource to a machine at CREATE and is deliberately inert
 * afterwards. Moving a live resource has to roll it, and a resource with a
 * local volume comes up on the new box with an empty one — so an apply must
 * never do it implicitly. `service.setPlacement` is the surface that moves
 * something; this field only decides where it is born.
 */
describe("service placement is a create-time seed, not drift", () => {
  it("accepts `server` on a service and a compose stack", () => {
    const m = manifest({
      project: "acme",
      services: { web: { source: "image", image: "nginx", server: "frankfurt-1" } },
      composes: {
        obs: {
          source: "inline",
          content: "services:\n  a:\n    image: nginx\n",
          server: "frankfurt-1",
        },
      },
    });
    expect(m.services.web?.server).toBe("frankfurt-1");
    expect(m.composes.obs?.server).toBe("frankfurt-1");
  });

  // The summary is what the pending-changes bar shows. A machine name is not a
  // field the operator is deciding about again on every diff.
  it("keeps `server` out of the create summary", () => {
    const m = manifest({
      project: "acme",
      services: { web: { source: "image", image: "nginx", server: "frankfurt-1" } },
    });
    const changes = diffManifest(m, empty);
    expect(changes[0]).toEqual({
      kind: "create",
      resource: "service",
      name: "web",
      details: { source: "image", replicas: 1, image: "nginx" },
    });
  });

  // The load-bearing one: adding (or changing) `server` on a service that
  // already exists must NOT stage an update, or every apply would try to move
  // a running service — and, for anything with a volume, silently strand it.
  it("plans a no-op, not an update, when `server` appears on a live service", () => {
    const current: CurrentState = {
      services: {
        web: {
          name: "web",
          source: "image",
          image: "ghcr.io/acme/api:1.0.0",
          sourceSubdir: null,
          repo: null,
          branch: null,
          imageRepository: null,
          replicas: 1,
          command: null,
          entrypoint: null,
          ports: [],
          env: {},
          publicEnabled: false,
          previewsEnabled: false,
          preDeploy: null,
          postDeploy: null,
          buildConfig: null,
          restartCondition: "on-failure",
          restartMaxAttempts: null,
          restartDelayMs: 5000,
          restartWindowMs: null,
          cpuLimit: null,
          memoryLimitMb: null,
          cpuReservation: null,
          memoryReservationMb: null,
          diskLimitMb: null,
          swapLimitMb: null,
          pidsLimit: null,
        },
      },
      databases: {},
      composes: {},
    };
    const changes = diffManifest(
      manifest({
        project: "acme",
        services: {
          web: { source: "image", image: "ghcr.io/acme/api:1.0.0", server: "frankfurt-1" },
        },
      }),
      current,
    );
    expect(changes).toEqual([{ kind: "no-op", resource: "service", name: "web" }]);
  });
});
