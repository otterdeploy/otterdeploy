/**
 * Our hand-written auth tables carry every column better-auth writes.
 *
 * The plugins add columns in minor releases. A missing one has broken sign-in
 * related endpoints at runtime before (two-factor could not be enabled), and
 * from 1.7 it stops every auth request. This compares the tables the
 * configured instance expects with the Drizzle ones, so an upgrade that needs
 * a migration fails here instead.
 */
import * as schema from "@otterdeploy/db/schema";
import { getAuthTables } from "better-auth/db";
import { describe, expect, test } from "bun:test";
import { getTableColumns, getTableName, is, Table } from "drizzle-orm";

/* oxlint-disable-next-line node/no-process-env -- test env setup boundary, before the dynamic import below */
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/test";
/* oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above) */
process.env.REDIS_URL ??= "redis://127.0.0.1:1";
/* oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above) */
process.env.BETTER_AUTH_URL ??= "http://127.0.0.1:3000";
/* oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above) */
process.env.BETTER_AUTH_SECRET ??= "test-secret-test-secret-test-secret-0123456789";
/* oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above) */
process.env.CORS_ORIGIN ??= "http://127.0.0.1:3000";

const { auth } = await import("../index");

/** Drizzle tables by the key better-auth looks them up with. */
const tables = new Map<string, Table>();
for (const [key, value] of Object.entries(schema)) if (is(value, Table)) tables.set(key, value);

describe("auth tables", () => {
  for (const [model, expected] of Object.entries(getAuthTables(auth.options))) {
    test(`${model} has every column better-auth uses`, () => {
      const table = tables.get(expected.modelName) ?? tables.get(model);
      if (!table) throw new Error(`no Drizzle table for ${expected.modelName}`);
      const columns = Object.keys(getTableColumns(table));
      const missing = Object.entries(expected.fields)
        .map(([field, attribute]) => attribute.fieldName ?? field)
        .filter((field) => !columns.includes(field));
      expect(missing, getTableName(table)).toEqual([]);
    });
  }
});
