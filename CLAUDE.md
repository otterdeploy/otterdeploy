# otterdeploy

This file provides context about the project for AI assistants.

# All info needed from competitors are in the research and when not sure of things are apporaches lookup theirs. before going to the web

## Project Overview

- **Ecosystem**: Typescript

## Tech Stack

- **Runtime**: bun
- **Package Manager**: bun

### Frontend

- Framework: tanstack-router
- CSS: tailwind
- UI Library: shadcn-ui

### Backend

- Framework: hono
- API: orpc
- Validation: zod

### Database

- Database: postgres
- ORM: drizzle

### Authentication

- Provider: better-auth

### Additional Features

- Testing: vitest
- AI: vercel-ai
- Email: resend
- Payments: polar
- Job Queue: bullmq
- Logging: pino
- Observability: opentelemetry

## Project Structure

```
otterdeploy/
├── apps/
│   ├── web/         # Frontend application
│   ├── server/      # Backend API
│   ├── builder/     # BullMQ build worker, git-sourced services
│   ├── cli/         # End-user CLI (`otterdeploy`)
│   ├── otterd/      # Rust workspace: the per-node daemon (not yet wired into installs)
│   ├── www/         # Marketing site + docs (otterdeploy.com): Cloudflare Workers
│   └── get/         # get.otterdeploy.com install edge (CF Worker + R2)
├── packages/
│   ├── api/         # API layer (oRPC contracts + handlers + manifest schema)
│   ├── auth/        # Authentication (better-auth)
│   ├── db/          # Database schema
│   ├── email/       # Email (Resend) client & templates
│   ├── otterd-proto/ # zod mirror of the otterd wire contract (parity-tested against apps/otterd fixtures)
│   └── jobs/        # Job queue (BullMQ), workers, triggers, registry
```

## Deployment

- `apps/www` deploys through **Cloudflare Workers Builds** on push to `main`
  (build: `bun run build --filter=www`, deploy: `cd apps/www && bunx wrangler deploy`).
  There is no deploy job in GitHub Actions; CI only runs checks. The full set of
  dashboard build settings (root directory, non-production command,
  `BUN_VERSION`, API token) is in `apps/www/README.md` under "Deploy".

## Common Commands

- `bun install` - Install dependencies
- `bun dev` - Start development server
- `bun build` - Build for production
- `bun test` - Run tests
- `bun db:push` - Push database schema
- `bun db:studio` - Open database UI

## TypeScript Rules (enforced by lint, non-negotiable)

- **No type assertions.** `as const` is the ONLY permitted assertion. Every other
  form (`value as X`, `<X>value`, `value as unknown as X`) is banned, enforced at
  error level by `typescript/consistent-type-assertions` (`assertionStyle: "never"`)
  in `.oxlintrc.json`. If the types don't line up, fix the types: annotate the
  declaration, use `satisfies`, or narrow with a real type guard / schema parse.
  Do not blanket-disable the rule; a `// oxlint-disable-next-line` needs a comment
  justifying why the type system genuinely cannot express the fact (rare,
  third-party internals only).
- **Debt: PAID (2026-08-17).** The ~1,169 legacy assertion sites are gone; the
  repo-wide oxlint error count is ZERO and the lint CI job gates on it. Keep it
  at zero: never add a new assertion, and fix any that sneak in immediately.
- **JSON boundaries are parsed, not cast.** Decode with
  `schema.parse(JSON.parse(text))` inside a better-result boundary
  (`Result.try` / `Result.tryPromise` with a typed catch), never
  `JSON.parse(x) as T`, never `payload as MyShape`. (`z-json.ts` exports
  `zJsonObject` for jsonb column shapes; the previously-documented
  `parseJson`/`parseWith` helpers no longer exist.)
- **No raw try/catch in new code.** Use better-result (`Result.try`,
  `Result.tryPromise`, `matchError`/`matchErrorPartial`, `TaggedError`);
  promise `.catch(...)` swallowing counts as raw too — wrap best-effort
  cleanup in `Result.tryPromise` and ignore the Result. `try/finally`
  (no catch) for resource cleanup is fine.
- **Cron**: parse/validate with the native `Bun.cron.parse` via
  `packages/api/src/lib/cron.ts` — one parser for boundary validation and
  scheduler math. Do not reintroduce `cron-parser`.
- **Patch payloads**: build with `omitUndefined` from `@otterdeploy/shared/object`,
  never chains of `...(x !== undefined && { x })`.
- **Time is Temporal, not `Date`.** Import `Temporal` / `Intl` / `toTemporalInstant`
  from `@otterdeploy/shared/temporal` (backed by `temporal-polyfill`; the one swap
  point for native Temporal). In `apps/web`, format clocks through
  `@/shared/lib/clock.ts` (`clockFormatter`, `instantOf`, `epochMsOf`, `CLOCK_*`).
  No `new Date(...)`, `toLocaleTimeString`, or bare `Intl.DateTimeFormat` in new
  code. A `Date` may exist only at a library seam that demands one (d3 time-scale
  ticks, oRPC `z.date()` fields) and is converted with `instantOf` immediately.

## Design Context

The frontend design system is documented in two root files. Read them before building or changing any UI:

- **`PRODUCT.md`** (strategic): register is **product**; users are indie devs + platform engineers; personality is **"calm, confident infrastructure."** Five principles: tool-disappears-into-task, honest-about-system-state, calm-density, fast-is-a-feature, one-coherent-vocabulary. Anti-references: cluttered self-host UIs, enterprise cloud consoles, generic AI-SaaS templates.
- **`DESIGN.md`** (visual): North Star **"The Quiet Instrument."** Warm-neutral monochrome (ink `#141412`, canvas `#fbfbfa`) + one OKLCH blue accent (≤10% of any screen). One type family, Geist sans (human) + Geist mono (machine: IDs/hashes/logs). Flat by default, hairline `ring-1 ring-foreground/10`, shadows only on floating layers. Tokens live in `apps/web/src/index.css`. The `.impeccable/` dir holds the machine-readable sidecar + live-mode config.

These were generated by the `impeccable` design skill (`/impeccable`). WCAG 2.2 AA in both light and dark; honor `prefers-reduced-motion`. Never ship fake/seeded data. Unbuilt features get a "Coming soon" placeholder.

**Brand assets** live in `brand/`. See `brand/README.md`. The logo is a slashed zero; every icon,
favicon, lockup, and OG card is generated by `brand/scripts/build.sh` from one geometry definition
in `brand/scripts/build_svgs.py`. Files in `brand/logo/`, `brand/dist/`, and the icons in
`apps/web/public/` are build output, never hand-edit them. In the app, import
`OtterdeployMark` / `OtterdeployLogo` from `@/shared/components/brand/otterdeploy-logo` rather
than inlining the SVG.

## Data tables (list surfaces)

Every server-paginated list surface is built on **one** shell — do not hand-roll another
table, filter bar or drawer.

- **Filter meaning is declared once**, in `packages/shared/src/table-filters/`
  (`defineFilters(specs)`). The client filter functions and the SQL `WHERE` are compiled
  from the same specs, so the sidebar, the ⌘⇧F query bar, the URL and the database
  cannot disagree. Adding an operator means extending the closed `FilterOp` union — every
  engine then fails to compile until it handles it, which is the point.
- **Server**: `packages/api/src/lib/table/` — `createFeedHandler` gives filtering,
  facet counts, a histogram and cursor pagination (unique tiebreak, boundary snapping)
  over one `FeedInput`/`FeedPage` contract. Unmapped filter keys throw at construction.
- **Client**: `apps/web/src/shared/components/data-table/` — `<DataTable>` takes a column
  declaration and a `fetchPage`, and owns URL-held filters, virtualized rows, the
  histogram, the row sheet, keyboard navigation, and remembered columns/widths/density.
  Route search params use `tableSearchSchema({...filterParam.*})`; never a zod catchall,
  which pollutes route search types app-wide.
- TanStack Table **v9**: features are registered per product in
  `data-table/features.ts` and `data-grid/features.ts` (`TFeatures` is invariant, so a
  shared "all features" set does not typecheck). The pagination feature is deliberately
  absent — registering it truncates `getRowModel()` to a page.
- The audit log (`routes/_app/$orgSlug/_shell/audit.tsx`) is the reference surface.
  `docs/gap-audit-data-table-openstatus.md` records the review, the goals and every
  decision behind the design.

## Editing files (code editors)

Every surface that edits a file or a block of config uses
`apps/web/src/shared/components/code-editor/` (`CodeEditor`, `DotenvEditor`). Do not mount
CodeMirror on a page or hand-roll a textarea with a gutter.

- **Height is the component's job.** `sizing="fill"` takes the room its container has (a panel
  tab opts in with `fill: true` on its `PanelTabDef`); `sizing="content"` grows between a floor
  and a ceiling. Both scroll inside. Colours are the `--code-*` tokens in `index.css`.
- **Compose files are formatted by one module**, `packages/api/src/stack/compose/format.ts`,
  shared by the server and the browser. `readableComposeFile` only touches machine-written files
  (JSON, one-line YAML) and runs on every write path; `formatComposeFile` is the explicit
  "Format" action. Both compare the parsed file before and after and refuse to change its meaning.

## Maintenance

Keep CLAUDE.md updated when:

- Adding/removing dependencies
- Changing project structure
- Adding new features or services
- Modifying build/dev workflows

AI assistants should suggest updates to this file when they notice relevant changes.


<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:6cd5cc61 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking: do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge: do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->
