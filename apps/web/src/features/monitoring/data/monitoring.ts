/**
 * Monitoring collections for the active organization: checks, status pages,
 * incidents and maintenance windows. Every procedure is org-scoped through the
 * session (no org input), so each is one eager collection read through live
 * queries, the same shape as `registryCollection`.
 *
 * Checks ride the collection for create/update/delete (optimistic rows). The
 * other three are READ collections: their writes return richer rows than the
 * list (an incident's timeline, a page's parts) and carry a `version` the
 * server checks, so they go through direct `orpc.monitoring.*` calls followed
 * by the matching `invalidate*()`. Every server write also publishes a
 * `monitoring` resync on the org event stream (use-org-events.ts refetches
 * all four), so another session's edit shows up without a poll.
 */

import { omitUndefined } from "@otterdeploy/shared/object";
import { persistedCollectionOptions } from "@tanstack/browser-db-sqlite-persistence";
import { createCollection } from "@tanstack/db";
import { queryCollectionOptions } from "@tanstack/query-db-collection";

import { persistence } from "@/shared/db/sqlite-persistence";
import { orpc, queryClient } from "@/shared/server/orpc";

const checksKey = () => orpc.monitoring.checks.list.queryKey({ input: undefined });
const pagesKey = () => orpc.monitoring.statusPages.list.queryKey({ input: undefined });
const incidentsKey = () => orpc.monitoring.incidents.list.queryKey({ input: undefined });
const maintenanceKey = () => orpc.monitoring.maintenance.list.queryKey({ input: undefined });

// ─── Checks ───────────────────────────────────────────────────────────────

const checksQueryOptions = queryCollectionOptions({
  // Stable id: keys the persisted SQLite table (see projectCollection).
  id: "monitoring-checks",
  ...orpc.monitoring.checks.list.queryOptions({ input: undefined }),
  queryKey: checksKey(),
  queryFn: async () => orpc.monitoring.checks.list.call(),
  // Response times and uptime move every round; only a change of state is pushed.
  refetchInterval: 30_000,
  onInsert: async ({ transaction }) => {
    await Promise.all(
      transaction.mutations.map(async (m) => {
        const row = m.modified;
        await orpc.monitoring.checks.create.call({
          name: row.name,
          protocol: row.protocol,
          target: row.target,
          intervalSeconds: row.intervalSeconds,
          timeoutMs: row.timeoutMs,
          enabled: row.enabled,
        });
        // The optimistic row has a temp id and version; the refetch replaces it.
        void queryClient.invalidateQueries({ queryKey: checksKey() });
      }),
    );
  },
  onUpdate: async ({ transaction }) => {
    await Promise.all(
      transaction.mutations.map(async (m) => {
        const c = m.changes;
        await orpc.monitoring.checks.update.call({
          id: m.original.id,
          version: m.original.version,
          ...omitUndefined({
            name: c.name,
            protocol: c.protocol,
            target: c.target,
            intervalSeconds: c.intervalSeconds,
            timeoutMs: c.timeoutMs,
            enabled: c.enabled,
          }),
        });
        // The server bumped `version`; the optimistic row still has the old one.
        void queryClient.invalidateQueries({ queryKey: checksKey() });
      }),
    );
  },
  onDelete: async ({ transaction }) => {
    await Promise.all(
      transaction.mutations.map((m) =>
        orpc.monitoring.checks.delete.call({ id: m.original.id, version: m.original.version }),
      ),
    );
  },
  queryClient,
  getKey: (item) => item.id,
});

export type CheckRow = Awaited<ReturnType<typeof orpc.monitoring.checks.list.call>>[number];

// Two-branch createCollection with pinned generics: see projectCollection
// (features/projects/data/project.ts) for why the ternary can't be inlined.
export const checksCollection = persistence
  ? createCollection(
      persistedCollectionOptions<CheckRow, string | number>({
        ...checksQueryOptions,
        persistence,
        schemaVersion: 1,
      }),
    )
  : createCollection(checksQueryOptions);

// ─── Status pages ─────────────────────────────────────────────────────────

const pagesQueryOptions = queryCollectionOptions({
  id: "monitoring-status-pages",
  ...orpc.monitoring.statusPages.list.queryOptions({ input: undefined }),
  queryKey: pagesKey(),
  queryFn: async () => orpc.monitoring.statusPages.list.call(),
  queryClient,
  getKey: (item) => item.id,
});

export type StatusPageRow = Awaited<
  ReturnType<typeof orpc.monitoring.statusPages.list.call>
>[number];

export const statusPagesCollection = persistence
  ? createCollection(
      persistedCollectionOptions<StatusPageRow, string | number>({
        ...pagesQueryOptions,
        persistence,
        schemaVersion: 1,
      }),
    )
  : createCollection(pagesQueryOptions);

// ─── Incidents ────────────────────────────────────────────────────────────

const incidentsQueryOptions = queryCollectionOptions({
  id: "monitoring-incidents",
  ...orpc.monitoring.incidents.list.queryOptions({ input: undefined }),
  queryKey: incidentsKey(),
  queryFn: async () => orpc.monitoring.incidents.list.call(),
  queryClient,
  getKey: (item) => item.id,
});

export type IncidentRow = Awaited<ReturnType<typeof orpc.monitoring.incidents.list.call>>[number];

export const incidentsCollection = persistence
  ? createCollection(
      persistedCollectionOptions<IncidentRow, string | number>({
        ...incidentsQueryOptions,
        persistence,
        schemaVersion: 1,
      }),
    )
  : createCollection(incidentsQueryOptions);

// ─── Maintenance ──────────────────────────────────────────────────────────

const maintenanceQueryOptions = queryCollectionOptions({
  id: "monitoring-maintenance",
  ...orpc.monitoring.maintenance.list.queryOptions({ input: undefined }),
  queryKey: maintenanceKey(),
  queryFn: async () => orpc.monitoring.maintenance.list.call(),
  queryClient,
  getKey: (item) => item.id,
});

export type MaintenanceRow = Awaited<
  ReturnType<typeof orpc.monitoring.maintenance.list.call>
>[number];

export const maintenanceCollection = persistence
  ? createCollection(
      persistedCollectionOptions<MaintenanceRow, string | number>({
        ...maintenanceQueryOptions,
        persistence,
        schemaVersion: 1,
      }),
    )
  : createCollection(maintenanceQueryOptions);

// ─── Invalidation ─────────────────────────────────────────────────────────

export function invalidateStatusPages() {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: pagesKey() }),
    // A page's detail (components, domains) is its own query.
    queryClient.invalidateQueries({ queryKey: orpc.monitoring.statusPages.get.key() }),
  ]);
}

export function invalidateIncidents() {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: incidentsKey() }),
    queryClient.invalidateQueries({ queryKey: orpc.monitoring.incidents.get.key() }),
  ]);
}

export function invalidateMaintenance() {
  return queryClient.invalidateQueries({ queryKey: maintenanceKey() });
}

/** Everything monitoring: what the org stream's `monitoring` resync triggers. */
export function refetchMonitoring() {
  return Promise.all([
    checksCollection.utils.refetch(),
    statusPagesCollection.utils.refetch(),
    incidentsCollection.utils.refetch(),
    maintenanceCollection.utils.refetch(),
    queryClient.invalidateQueries({ queryKey: orpc.monitoring.statusPages.get.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.monitoring.incidents.get.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.monitoring.statusPages.subscribers.list.key() }),
  ]);
}
