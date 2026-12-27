# www

Marketing landing page **and** documentation for Otterdeploy, served at
`otterdeploy.com` (landing) and `otterdeploy.com/docs` (docs).

## Stack

- **TanStack Start** (request-time SSR on Cloudflare Workers), same router family as `apps/web`
- **Fumadocs** (`fumadocs-core` / `fumadocs-ui` / `fumadocs-mdx`) for docs
- **Tailwind v4**, reusing `apps/web`'s brand tokens (see `src/styles/app.css`)

## Layout

```
content/docs/*.mdx        # documentation pages (+ meta.json for ordering)
src/routes/index.tsx      # landing page
src/routes/docs/$.tsx     # docs catch-all (server + client loader)
src/routes/api/search.ts  # search endpoint
src/lib/collections.ts    # Fumadocs MDX collection: content dir + frontmatter schema
src/lib/source.ts         # Fumadocs content source (baseUrl: /docs)
src/styles/app.css        # Tailwind + Fumadocs preset + shared brand tokens
```

`src/routeTree.gen.ts` is generated (gitignored). The `fumadocs-mdx` Vite
plugin compiles the collection in `src/lib/collections.ts` in place, so docs
content needs no generated files.

## Develop

```bash
bun dev:www          # via turbo + portless (www.otterdeploy)
# or, plain vite:
PORT=3002 bunx --bun vite dev    # from apps/www
```

## Deploy

Cloudflare Workers Builds deploys the `otterdeploy-www` Worker on every push
to `main`; there is no deploy job in GitHub Actions. The build settings live in
the Cloudflare dashboard (Workers & Pages > otterdeploy-www > Settings > Build),
not in this repository, so keep them equal to this table:

| Setting                          | Value                                                  |
| -------------------------------- | ------------------------------------------------------ |
| Root directory                   | `/` (the monorepo root, where `bun.lock` lives)        |
| Build command                    | `bun run build --filter=www`                           |
| Deploy command                   | `cd apps/www && bunx wrangler deploy`                  |
| Non-production deploy command    | `cd apps/www && bunx wrangler versions upload`         |
| Build variable `BUN_VERSION`     | `1.5.0` (CI's version; the image default is older)     |
| API token                        | an existing, unrolled token with Workers edit access   |

Wrangler has to run from `apps/www`: Nitro writes the real config to
`.output/server/wrangler.json` and points `apps/www/.wrangler/deploy/config.json`
at it. At the repo root there is no Wrangler config, and Wrangler's
auto-detection refuses to guess inside a workspace.

To reproduce a deploy without credentials:

```bash
bun install --frozen-lockfile
env -u OTTERDEPLOY_OPENAPI_SPEC_URL -u OTTERSTACK_OPENAPI_SPEC_URL \
  bun run build --filter=www
cd apps/www && bunx wrangler deploy --dry-run
```

A Workers Builds failure reported within seconds of the push never reached
this code: no container clones, installs, and builds that fast (a healthy run
takes a few minutes). That is a dashboard problem, usually a deleted or rolled
build API token or a broken GitHub connection, and the build log's first lines
name it.

## Generated API reference (OpenAPI)

The server already emits an OpenAPI 3.1 spec from the oRPC contracts
(`apps/server/src/index.ts`, `OpenAPIHandler` + `OpenAPIReferencePlugin`),
served live at `/api/reference/spec.json`.

The Vite build loads and validates that document through
`src/lib/openapi-loader.ts`, then embeds the public specification snapshot for
`src/lib/openapi.ts`. It also runs Fumadocs once as a build preflight. In the
deployed Worker, Fumadocs generates one page per operation under
`/docs/openapi` lazily on the first reference request per isolate, including
schemas and request examples;
`content/docs/openapi/index.mdx` remains as a stable overview even when
operation generation is unavailable. Live browser requests are disabled: the
public docs neither collect API credentials nor assume a self-hosted control
plane's CORS policy. Generated operation pages are `noindex, follow` and stay
out of the sitemap and llms indexes; the authored overview is the indexable
entry point while the site establishes its search footprint.

Set `OTTERDEPLOY_OPENAPI_SPEC_URL` to the absolute HTTPS
`/api/reference/spec.json` URL of the control plane whose operations the
production docs should publish. It must be available to the Vite build (for
Cloudflare Workers Builds, configure it as a build variable or secret); a
runtime Worker binding alone is too late. Existing deployments using the
pre-rename `OTTERSTACK_OPENAPI_SPEC_URL` variable remain supported as a
fallback, but should migrate to the current name. Use the control plane's
canonical, client-reachable origin rather than a private build-network alias.
The loader pins generated request examples to that configured origin plus the
control plane's fixed `/api/reference` handler prefix; this also prevents an
internal HTTP proxy hop from leaking into examples for a public HTTPS endpoint.
Local development defaults to
`http://localhost:3000/api/reference/spec.json`. Vite captures the document
when a production build or local dev server starts, so restart the dev server
after the control-plane schema changes. With no production URL, the build
intentionally publishes the stable overview without operation pages. Once a
URL is configured, an invalid, empty, unavailable, or slow source fails the
production build so an existing reference is not replaced by hundreds of 404s.
Development reports the failure and keeps the overview available.

See https://fumadocs.dev/docs/integrations/openapi (and the **Without RSC**
variant: TanStack Start does not use React Server Components).
