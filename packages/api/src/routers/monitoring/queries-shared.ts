/**
 * Shared pieces of the monitoring query modules: the write outcome every
 * versioned update reports, the Date↔ISO seam, and the component-ownership
 * check that incidents and maintenance windows both need.
 */
import type {
  HealthCheckId,
  OrganizationId,
  StatusPageComponentId,
  StatusPageId,
} from "@otterdeploy/shared/id";
import type { PgColumn } from "drizzle-orm/pg-core";

import { db } from "@otterdeploy/db";
import { healthCheck, statusPage, statusPageComponent } from "@otterdeploy/db/schema";
import { toTemporalInstant } from "@otterdeploy/shared/temporal";
import { Result } from "better-result";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";

import { isUniqueViolation } from "../../lib/pg-error";

export interface Scope {
  organizationId: OrganizationId;
}

/**
 * What a versioned write found.
 *
 *   updated:  the row existed at the version the caller read; here it is after.
 *   conflict: the row exists but at another version: someone wrote first.
 *   missing:  no such row in this organization.
 *
 * The handler maps these to 200 / 409 / 404. Separating them matters: a 404
 * for a stale write would tell the operator the record vanished.
 */
export type WriteOutcome<T> =
  | { kind: "updated"; row: T }
  | { kind: "conflict" }
  | { kind: "missing" };

/** A record named in a request body (a check, a component) that is not this organization's. */
export interface ForeignReference {
  kind: "foreign-reference";
}

/** `missing` here means the parent the row hangs from (a page) is not the caller's. */
export type CreateOutcome<T> =
  | { kind: "created"; row: T }
  | { kind: "duplicate" }
  | { kind: "missing" };

/** The driver's `Date`, converted at once and never handled again. */
export function toIso(value: Date): string {
  return toTemporalInstant.call(value).toString();
}

export function toIsoOrNull(value: Date | null): string | null {
  return value === null ? null : toIso(value);
}

/** An ISO instant as a `timestamptz` value, without constructing a `Date`. */
export function instantSql(iso: string): SQL {
  return sql`${iso}::timestamptz`;
}

/** The server's clock as a `timestamptz` expression. */
export const nowSql: SQL = sql`now()`;

/** `version + 1` for an optimistic-concurrency bump. */
export function bump(column: { name: string }): SQL {
  return sql`${sql.identifier(column.name)} + 1`;
}

/**
 * Whether every id names a component inside the organization.
 *
 * Components are addressed from incidents and windows across pages, so the
 * check is on the organization rather than one page: a member may link an
 * incident to a component on any of their pages, and never to another
 * organization's.
 */
export async function componentsBelongToOrg(
  scope: Scope,
  ids: readonly StatusPageComponentId[],
): Promise<boolean> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return true;
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(statusPageComponent)
    .where(
      and(
        eq(statusPageComponent.organizationId, scope.organizationId),
        inArray(statusPageComponent.id, unique),
      ),
    );
  return (row?.n ?? 0) === unique.length;
}

/** Whether the check is one of the organization's. A component may only bind its own. */
export async function checkBelongsToOrg(scope: Scope, id: HealthCheckId): Promise<boolean> {
  const [row] = await db
    .select({ id: healthCheck.id })
    .from(healthCheck)
    .where(and(eq(healthCheck.id, id), eq(healthCheck.organizationId, scope.organizationId)));
  return row !== undefined;
}

/** Fold a write's rejection into `duplicate` when a unique index refused it. */
export function duplicateOrThrow(error: unknown): { kind: "duplicate" } {
  if (isUniqueViolation(error)) return { kind: "duplicate" };
  throw error;
}

/** True when the page is the caller's. Every part-create goes through this. */
export async function pageExists(scope: Scope, statusPageId: StatusPageId): Promise<boolean> {
  const [row] = await db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(
      and(eq(statusPage.id, statusPageId), eq(statusPage.organizationId, scope.organizationId)),
    );
  return row !== undefined;
}

interface OwnedTable {
  id: PgColumn;
  organizationId: PgColumn;
}

/** The row with this id, inside the caller's organization. */
export function owned(table: OwnedTable, scope: Scope, id: string): SQL | undefined {
  return and(eq(table.id, id), eq(table.organizationId, scope.organizationId));
}

/** The same row, but only at the version the caller read: the optimistic-concurrency predicate. */
export function ownedAt(
  table: OwnedTable & { version: PgColumn },
  scope: Scope,
  id: string,
  version: number,
): SQL | undefined {
  return and(owned(table, scope, id), eq(table.version, version));
}

/** Insert one row; a unique index refusing it is `duplicate`, anything else throws. */
export async function insertRow<T>(
  insert: () => Promise<T[]>,
  label: string,
): Promise<{ kind: "created"; row: T } | { kind: "duplicate" }> {
  const inserted = await Result.tryPromise({ try: insert, catch: (error) => error });
  if (inserted.isErr()) return duplicateOrThrow(inserted.error);
  const [row] = inserted.value;
  if (!row) throw new Error(`${label} insert returned no row`);
  return { kind: "created", row };
}
