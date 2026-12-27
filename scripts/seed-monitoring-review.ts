/**
 * Local review data for Monitoring. Never run by the installer, CI or any
 * package script: invoke it by hand against a loopback database.
 *
 *   bun --env-file .env scripts/seed-monitoring-review.ts [orgSlug] [--reset]
 *
 * Writes a believable organization's worth of configuration (checks, two
 * status pages with components, a domain and subscribers, an open and a
 * resolved incident with their timelines, an upcoming maintenance window). It
 * writes no result or uptime figure: the check runner produces those once the
 * server is up.
 *
 * Refuses to touch an organization that already has monitoring data unless
 * `--reset` is given, which deletes that organization's monitoring rows first.
 */
import { SQL } from "bun";

import { createId, ID_PREFIX } from "../packages/shared/src/id";

const args = Bun.argv.slice(2);
const reset = args.includes("--reset");
const orgSlug = args.find((a) => !a.startsWith("--")) ?? "acme";

// oxlint-disable-next-line node/no-process-env -- standalone local-only seed validates the connection boundary
const url = process.env.DATABASE_URL;
if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)) {
  throw new Error("Review data can only be seeded into a loopback database.");
}

const sql = new SQL(url);

const [org] = await sql`SELECT id FROM organization WHERE slug = ${orgSlug}`;
if (!org) throw new Error(`No organization with slug "${orgSlug}" in this database.`);
const organizationId = org.id;

const [existing] = await sql`
  SELECT (SELECT count(*) FROM health_check WHERE organization_id = ${organizationId})
       + (SELECT count(*) FROM status_page WHERE organization_id = ${organizationId})
       + (SELECT count(*) FROM incident WHERE organization_id = ${organizationId})
       + (SELECT count(*) FROM maintenance_window WHERE organization_id = ${organizationId}) AS n`;
if (Number(existing.n) > 0) {
  if (!reset) {
    throw new Error(`"${orgSlug}" already has monitoring data. Pass --reset to replace it.`);
  }
  // Deleting the parents cascades to components, domains, subscribers, updates
  // and the incident/maintenance component links.
  await sql`DELETE FROM incident WHERE organization_id = ${organizationId}`;
  await sql`DELETE FROM maintenance_window WHERE organization_id = ${organizationId}`;
  await sql`DELETE FROM status_page WHERE organization_id = ${organizationId}`;
  await sql`DELETE FROM health_check WHERE organization_id = ${organizationId}`;
}

// ─── Checks ───────────────────────────────────────────────────────────────

const storefront = createId(ID_PREFIX.healthCheck);
const checkout = createId(ID_PREFIX.healthCheck);
const certificate = createId(ID_PREFIX.healthCheck);
for (const [id, name, protocol, target, interval, timeout] of [
  [storefront, "Storefront", "http", "https://store.example.test", 60, 10_000],
  [checkout, "Checkout API", "http", "https://api.example.test/health", 30, 5_000],
  [certificate, "Store certificate", "tls", "store.example.test", 3_600, 10_000],
] as const) {
  await sql`
    INSERT INTO health_check (id, organization_id, name, protocol, target, interval_seconds, timeout_ms)
    VALUES (${id}, ${organizationId}, ${name}, ${protocol}, ${target}, ${interval}, ${timeout})`;
}

// ─── Status pages ─────────────────────────────────────────────────────────

const publicPage = createId(ID_PREFIX.statusPage);
const draftPage = createId(ID_PREFIX.statusPage);
await sql`
  INSERT INTO status_page (id, organization_id, slug, name, description, accent, visibility, published_at)
  VALUES (${publicPage}, ${organizationId}, 'acme', 'Acme status',
          'Service health and updates for Acme.', '#315dd3', 'public', now())`;
await sql`
  INSERT INTO status_page (id, organization_id, slug, name, description, accent, visibility)
  VALUES (${draftPage}, ${organizationId}, 'internal', 'Internal services',
          'A private draft for the team.', '#315dd3', 'private')`;

const storeComponent = createId(ID_PREFIX.statusPageComponent);
const apiComponent = createId(ID_PREFIX.statusPageComponent);
const jobsComponent = createId(ID_PREFIX.statusPageComponent);
for (const [id, pageId, name, position, checkId] of [
  [storeComponent, publicPage, "Storefront", 0, storefront],
  [apiComponent, publicPage, "Checkout API", 1, checkout],
  [jobsComponent, publicPage, "Background jobs", 2, null],
  [createId(ID_PREFIX.statusPageComponent), draftPage, "Build pipeline", 0, null],
  [createId(ID_PREFIX.statusPageComponent), draftPage, "Control plane", 1, null],
] as const) {
  await sql`
    INSERT INTO status_page_component (id, status_page_id, organization_id, name, position, check_id)
    VALUES (${id}, ${pageId}, ${organizationId}, ${name}, ${position}, ${checkId})`;
}

await sql`
  INSERT INTO status_page_domain (id, status_page_id, organization_id, hostname)
  VALUES (${createId(ID_PREFIX.statusPageDomain)}, ${publicPage}, ${organizationId}, 'status.acme.test')`;
for (const email of ["team@acme.test", "ops@acme.test"]) {
  await sql`
    INSERT INTO status_page_subscriber (id, status_page_id, organization_id, email)
    VALUES (${createId(ID_PREFIX.statusPageSubscriber)}, ${publicPage}, ${organizationId}, ${email})`;
}

// ─── Incidents ────────────────────────────────────────────────────────────

interface SeedUpdate {
  status: "investigating" | "identified" | "monitoring" | "resolved";
  message: string;
  /** Minutes before the incident's last update; the timeline reads oldest first. */
  minutesAgo: number;
}

async function seedIncident(input: {
  title: string;
  startedMinutesAgo: number;
  postmortem: string;
  componentIds: string[];
  updates: SeedUpdate[];
}): Promise<void> {
  const id = createId(ID_PREFIX.incident);
  const last = input.updates[input.updates.length - 1];
  if (!last) throw new Error("an incident needs at least one update");
  await sql`
    INSERT INTO incident (id, organization_id, title, status, started_at, resolved_at, postmortem)
    VALUES (${id}, ${organizationId}, ${input.title}, ${last.status},
            now() - make_interval(mins => ${input.startedMinutesAgo}::int),
            CASE WHEN ${last.status} = 'resolved'
                 THEN now() - make_interval(mins => ${last.minutesAgo}::int) END,
            ${input.postmortem})`;
  for (const update of input.updates) {
    await sql`
      INSERT INTO incident_update (id, incident_id, organization_id, status, message, created_at)
      VALUES (${createId(ID_PREFIX.incidentUpdate)}, ${id}, ${organizationId}, ${update.status},
              ${update.message}, now() - make_interval(mins => ${update.minutesAgo}::int))`;
  }
  for (const componentId of input.componentIds) {
    await sql`INSERT INTO incident_component (incident_id, component_id) VALUES (${id}, ${componentId})`;
  }
}

await seedIncident({
  title: "Elevated checkout latency",
  startedMinutesAgo: 95,
  postmortem: "",
  componentIds: [apiComponent],
  updates: [
    {
      status: "investigating",
      message: "Checkout requests are slower than usual. We are looking into it.",
      minutesAgo: 95,
    },
    {
      status: "identified",
      message: "A slow database query on the orders table is the cause. A fix is rolling out.",
      minutesAgo: 40,
    },
  ],
});

await seedIncident({
  title: "Storefront unavailable for some users",
  startedMinutesAgo: 60 * 24 * 3,
  postmortem: "A bad deploy shipped a broken cache key. Rolled back; added a canary step.",
  componentIds: [storeComponent, apiComponent],
  updates: [
    {
      status: "investigating",
      message: "Some visitors see an error page.",
      minutesAgo: 60 * 24 * 3,
    },
    {
      status: "identified",
      message: "The latest release is the cause. Rolling back.",
      minutesAgo: 60 * 24 * 3 - 25,
    },
    {
      status: "resolved",
      message: "The rollback finished and the storefront is healthy.",
      minutesAgo: 60 * 24 * 3 - 50,
    },
  ],
});

// ─── Maintenance ──────────────────────────────────────────────────────────

const windowId = createId(ID_PREFIX.maintenanceWindow);
await sql`
  INSERT INTO maintenance_window (id, organization_id, title, message, starts_at, ends_at)
  VALUES (${windowId}, ${organizationId}, 'Database upgrade',
          'Checkout may be read-only for a few minutes.',
          now() + interval '2 days', now() + interval '2 days 1 hour')`;
await sql`
  INSERT INTO maintenance_component (maintenance_window_id, component_id)
  VALUES (${windowId}, ${apiComponent}), (${windowId}, ${jobsComponent})`;

await sql.close();
console.log(`Seeded monitoring review data into "${orgSlug}".`);
