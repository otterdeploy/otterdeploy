# Docker Compose stacks

Status: **shipped**: all six phases below are built. Owner: platform.
Last verified: 2026-07-26.

Evidence, phase by phase: `resource_type` carries `compose` and `compose_resource` exists
(1); `packages/api/src/stack/compose/{parse,normalize,to-spec}.ts` with tests (2);
`apps/builder/src/compose-build.ts` → `runComposeBuild`, wired from `pipeline.ts` (3);
`packages/api/src/swarm/compose.ts` plus `routers/compose/{deploy,reconcile,delete}.ts` (4);
the wizard's compose step and `graph/compose-group-node.tsx`, with no `comingSoon` left (5);
per-service exposure through the child's own settings, summarised read-only on the stack
panel (6).

One rule set after this document was written and worth carrying forward: public exposure for
a stack's children is owned **solely** by the child service's Settings tab. Compose-file ports
seed exposure on first apply only; afterwards the service record is the source of truth and
reconciles must not wipe an imperative route change. Do not reintroduce a second writable
exposure surface on the stack panel.

Read the sections below as design background.

Deploy a user-supplied `compose.yml` as a first-class resource, a **stack** of
N services managed as one unit. Chosen over "explode into N independent service
resources" because a compose file is an atomic mini-application (shared network,
`depends_on`, volumes) and users expect one deploy/stop/remove action.

## Why this is tractable (reuse, not rebuild)

The platform is **already** a stack engine:

- **Internal model**: `packages/api/src/stack/schema.ts` (`StackFile`/`StackService`)
  is a compose-compatible Zod model (image, command, env, ports, volumes,
  healthcheck, deploy, depends_on). We parse *into* this, not a new shape.
- **YAML**: `Bun.YAML.parse`/`stringify` is already used (`render/to-compose.ts`).
  No new dependency; parsing happens **server-side** (web just ships raw text).
- **Deploy primitive**: `swarm/service.ts#provisionSwarmService` + `ensureProjectNetwork`
  already deploy ONE service (env/ports/mounts/healthcheck) on a per-project
  overlay network with DNS-by-service-name. A compose stack = call this **per
  compose service**, all on the same project overlay net, tagged with one stack
  namespace label so we can list/remove them as a unit.
- **Builder**: `apps/builder` already builds git/Dockerfile/railpack → image →
  registry. A compose service with `build:` reuses that per service.

So "native stack deploy" is **not** `docker stack deploy -c` (CLI, manager-only,
fragile). It is: parse compose → for each service produce a `SwarmServiceSpec` →
`provisionSwarmService`, labelled `otterdeploy.stack=<resourceId>`. Lifecycle =
list/remove services by that label.

## Data model

New resource `type: 'compose'` (alongside `service`/`database`). One compose
resource = one stack = one `deployment` per deploy (reuses the deployment table).
Sub-services are **not** separate `resource` rows. They're swarm services owned
by the compose resource, surfaced in the graph as a group node that expands.

New `compose_resource` table (parallel to `service_resource`):

| col | type | note |
|---|---|---|
| resourceId | PK/FK → resource | |
| source | enum `inline`\|`git` | pasted file, or a compose path in a repo |
| composeContent | text, nullable | inline source: the raw YAML |
| composePath | text, nullable | git source: path to compose file (default `./compose.yml`) |
| gitRepoUrl/gitRef/sourceSubdir | text | git source |
| stackName | text unique | swarm namespace (`<projectSlug>-<resourceSlug>`) |
| services | jsonb | **derived** parse summary for UI (name, image, hasBuild, ports). Refreshed on save/deploy, never authoritative |
| exposed | jsonb | wizard/manifest SEED of which `service:port` start out public. Applied once, the first time each service is created (`reconcileStackServices`), via the same `exposeService` primitive a standalone service's Settings toggle calls. Not read again after that: each child `service_resource`'s own `publicEnabled`/`publicDomain` is the single source of truth from then on (od-80d). There is no stack-level "edit exposures" write path. |
| forceUpdateCounter | int | force swarm task diff |

`${VAR}` interpolation: compose `${FOO}` refs resolve at deploy time, narrowest
scope first:

1. the stack's own variables (`stack_env_var`, keyed by the stack resource);
2. the project variables of the stack's environment (`project_env_var`, the
   bag `${{project.X}}` / `${{environment.X}}` read);
3. the file's own `${FOO:-default}`; otherwise empty.

A child service's own `service_env_var` rows sit above all three: they are
seeded from the interpolated file when the child is first created, then owned
by the operator. Every install path (wizard, manifest apply, `compose.create`)
writes a stack's `${VAR}` values to step 1 only, so two stacks that both want
`POSTGRES_PASSWORD` never share or rotate each other's value. Sharing
a value across stacks is the explicit act of setting it on the project and not
on the stacks. The stack panel's Variables tab shows each ref with the scope
that supplies it (`compose.listVariables` / `setVariable` / `deleteVariable`).

Upgrade: migration `20261007140000_stack_env_var` COPIES each project variable
that exactly one stack references into that stack's own variables (value and
flags verbatim) and leaves the project row in place, so every stack resolves
the same value before and after. Keys two or more stacks reference stay shared.

`build.args` read the same bag, loaded by the build worker before it builds
(`routers/compose/build-vars.ts`, `apps/builder/src/compose-build-args.ts`). An
arg without a value takes the same-named variable and is otherwise not passed;
it is never read from the builder's own environment. Values that come from a
secret variable are masked in the build log, but they do land in the image
history. A service Railpack builds gets the args as build-time environment
variables.

## Phases

1. **Foundation (this PR)**: `resource_type` enum `compose`; `compose_resource`
   table + relations; id prefix; manifest `compose` source variant. Needs `db:push`.
2. **Parse + normalize**: `stack/compose/parse.ts`: `Bun.YAML.parse` → validate →
   normalize each service into `StackService`-ish + classify `image:` vs `build:`.
   Pure, unit-tested. Reused by builder + deploy + UI preview.
3. **Builder**: `composeBuild()` in `apps/builder`: for each `build:` service run
   the existing dockerfile/railpack path → push → rewrite to the built image tag;
   `image:` services pass through. Replaces the railpack-fallback stub in
   `pipeline.ts:176`. Output = resolved compose (all `image:`).
4. **Deploy + lifecycle**: `swarm/compose.ts`: resolved compose → per-service
   `SwarmServiceSpec` → `provisionSwarmService` on the project overlay net, labelled
   `otterdeploy.stack=<resourceId>`. Redeploy = reconcile the label set (create new,
   update changed, remove gone). Stop/remove = remove all by label. Runtime status =
   aggregate of the N services' tasks.
5. **Frontend**: wizard compose step (paste/upload → server-parse preview of
   detected services) ; `${VAR}` promotion; expose-which-service mapping; graph
   group node; remove `comingSoon`.
6. **Networking/domains**: exposed `service:port` → Caddy route, minted by
   seeding the CHILD service's own `publicEnabled`/`publicDomain` (reuses the
   per-service `proxy_route` path standalone services already use) the first
   time it's created. Public exposure afterwards is owned exclusively by that
   child's own Settings tab. The stack panel only shows a read-only summary
   with a "Manage" link into it (od-80d).

## Deferred / non-goals (v1)

- Compose `secrets`/`configs` top-level (swarm secrets): Phase 6+.
- `extends`, multiple compose files / overrides, `profiles`: later.
- `depends_on` strict ordering beyond best-effort (swarm has no native wait).
- Bind mounts to host paths (security): volumes only.
