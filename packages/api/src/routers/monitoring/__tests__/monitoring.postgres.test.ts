/**
 * Monitoring control plane, every procedure, against a migrated database.
 *
 * Each family (checks, status pages and their parts, incidents, maintenance)
 * is driven as real callers through the real middleware ladder: an org owner, a
 * plain member (a real better-auth session), API keys of three kinds, and the
 * owner of a second organization. For every procedure the file asserts:
 *
 *   - the happy path, including the `monitoring` resync on the org stream;
 *   - a record that belongs to another organization (NOT_FOUND by id, FORBIDDEN
 *     when it is named inside a body);
 *   - an under-scoped caller (member on publish and subscribers, keys of every
 *     kind), and that a RE-READ after the denial shows nothing changed and no
 *     resync was published;
 *   - a stale `version` (CONFLICT, and only on a stale version).
 *
 * The public status endpoint's query is proven not to leak: drafts, private
 * pages, other pages' components, other organizations, postmortems, check
 * targets, domains and subscriber addresses.
 */
import type { AnyProcedure } from "@orpc/server";
import type { OrganizationId } from "@otterdeploy/shared/id";

import { createProcedureClient, isProcedure, ORPCError } from "@orpc/server";
import { auth } from "@otterdeploy/auth";
import { db } from "@otterdeploy/db";
import { incident, organization, statusPage } from "@otterdeploy/db/schema";
import { createId, ID_PREFIX } from "@otterdeploy/shared/id";
import { Result } from "better-result";
import { eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";

import type { ApiKeyActor } from "../../../authz/actor";
import type { Context } from "../../../context";

vi.mock("../../project/project-event-bus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../project/project-event-bus")>()),
  publishOrgEvent: vi.fn(),
}));

const { publishOrgEvent } = await import("../../project/project-event-bus");
const { appRouter } = await import("../..");
const {
  checkSchema,
  incidentDetailSchema,
  maintenanceWindowSchema,
  statusPageComponentSchema,
  statusPageDetailSchema,
  statusPageDomainSchema,
  statusPageListItemSchema,
  statusPageSchema,
  statusPageSubscriberSchema,
} = await import("../contract");
const { readPublicStatusPage } = await import("../public");
const {
  createKeyContext,
  createOwnerContext,
  createRequestContext,
  openRegistration,
  signIn,
  signUp,
} = await import("../../../__tests__/postgres-actors");
const { seedOrganization, uniq } = await import("../../../__tests__/postgres-seed");

// ─── Calling a procedure as someone ───────────────────────────────────────

const procedures = new Map<string, AnyProcedure>();
(function walk(node: unknown, path: readonly string[]) {
  if (isProcedure(node)) {
    procedures.set(path.join("."), node);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, child] of Object.entries(node)) walk(child, [...path, key]);
})(appRouter.monitoring, ["monitoring"]);

type Outcome =
  | { kind: "ok"; output: unknown }
  | { kind: "refused"; code: string; status: number; message: string; data: unknown }
  | { kind: "untyped"; message: string };

async function call(name: string, context: Context, input?: unknown): Promise<Outcome> {
  const procedure = procedures.get(name);
  if (!procedure) throw new Error(`no procedure ${name}`);
  const client = createProcedureClient(procedure, { context, path: name.split(".") });
  const called = await Result.tryPromise({ try: () => client(input), catch: (error) => error });
  if (called.isOk()) return { kind: "ok", output: called.value };
  const error = called.error;
  if (error instanceof ORPCError && error.status < 500) {
    return {
      kind: "refused",
      code: error.code,
      status: error.status,
      message: error.message,
      data: error.data,
    };
  }
  return { kind: "untyped", message: error instanceof Error ? error.message : String(error) };
}

/** A call that must succeed, parsed through the contract's own output schema. */
async function run<T>(
  schema: z.ZodType<T>,
  name: string,
  context: Context,
  input?: unknown,
): Promise<T> {
  const outcome = await call(name, context, input);
  if (outcome.kind !== "ok") {
    throw new Error(`${name} should have succeeded: ${JSON.stringify(outcome)}`);
  }
  return schema.parse(outcome.output);
}

function refusal(code: string, status: number): unknown {
  return expect.objectContaining({ kind: "refused", code, status });
}

const FORBIDDEN = refusal("FORBIDDEN", 403);
const NOT_FOUND = refusal("NOT_FOUND", 404);
const CONFLICT = refusal("CONFLICT", 409);

// ─── Actors ───────────────────────────────────────────────────────────────

let orgA: OrganizationId;
let orgB: OrganizationId;
let ownerA: Context;
let memberA: Context;
let ownerB: Context;
/** Full-access key of org A: capped at the member role, so no publish/subscribers. */
let keyA: Context;
/** A key minted with `monitoring:read` only. */
let readScopeKeyA: Context;
/** A key whose access level is read-only. */
let readOnlyKeyA: Context;
/** A key whose permission map does not mention monitoring at all. */
let otherScopeKeyA: Context;
/** Org B's key presented against org A: the actor's org is not the request's. */
let strayKey: Context;
let restoreRegistration: () => Promise<void>;

function keyWith(organizationId: OrganizationId, overrides: Partial<ApiKeyActor>): Context {
  const base = createKeyContext(organizationId, null);
  if (!base.apiKey) throw new Error("key context has no key");
  const apiKey: ApiKeyActor = { ...base.apiKey, ...overrides };
  return { ...base, actor: apiKey, apiKey };
}

async function createMemberContext(organizationId: OrganizationId): Promise<Context> {
  const user = await signUp("member");
  await auth.api.addMember({ body: { organizationId, userId: user.id, role: "member" } });
  return createRequestContext(await signIn(user.email));
}

beforeAll(async () => {
  restoreRegistration = await openRegistration();
  orgA = await seedOrganization("mon-a");
  orgB = await seedOrganization("mon-b");
  ownerA = await createOwnerContext(orgA);
  memberA = await createMemberContext(orgA);
  ownerB = await createOwnerContext(orgB);
  keyA = createKeyContext(orgA, null);
  readScopeKeyA = keyWith(orgA, { permissions: { monitoring: ["read"] } });
  readOnlyKeyA = keyWith(orgA, { accessLevel: "read" });
  otherScopeKeyA = keyWith(orgA, { permissions: { project: ["read"] } });
  strayKey = { ...createKeyContext(orgB, null), activeOrganizationId: orgA };
  return async () => {
    await restoreRegistration();
  };
});

beforeEach(() => {
  vi.mocked(publishOrgEvent).mockClear();
});

function resynced(organizationId: OrganizationId) {
  expect(publishOrgEvent).toHaveBeenCalledWith(organizationId, "monitoring");
}

function notResynced() {
  expect(publishOrgEvent).not.toHaveBeenCalled();
}

// ─── Fixtures through the product's own procedures ────────────────────────

function newCheck(context: Context = ownerA, overrides: Record<string, unknown> = {}) {
  return run(checkSchema, "monitoring.checks.create", context, {
    name: `check ${uniq()}`,
    protocol: "http",
    target: "https://shop.example.com/health",
    intervalSeconds: 60,
    timeoutMs: 10_000,
    ...overrides,
  });
}

function newPage(context: Context = ownerA, overrides: Record<string, unknown> = {}) {
  return run(statusPageSchema, "monitoring.statusPages.create", context, {
    name: `Page ${uniq()}`,
    slug: `page-${uniq()}`,
    visibility: "public",
    ...overrides,
  });
}

function newComponent(
  statusPageId: string,
  context: Context = ownerA,
  overrides: Record<string, unknown> = {},
) {
  return run(statusPageComponentSchema, "monitoring.statusPages.components.create", context, {
    statusPageId,
    name: `Component ${uniq()}`,
    ...overrides,
  });
}

function newIncident(componentIds: string[], context: Context = ownerA) {
  return run(incidentDetailSchema, "monitoring.incidents.create", context, {
    title: `Incident ${uniq()}`,
    message: "We are looking into it.",
    componentIds,
  });
}

function newWindow(componentIds: string[], context: Context = ownerA) {
  return run(maintenanceWindowSchema, "monitoring.maintenance.create", context, {
    title: `Window ${uniq()}`,
    startsAt: "2099-11-01T10:00:00.000Z",
    endsAt: "2099-11-01T11:00:00.000Z",
    componentIds,
  });
}

const idsOf = (rows: readonly { id: string }[]) => rows.map((r) => r.id);

// ─── Checks ───────────────────────────────────────────────────────────────

describe("monitoring.checks", () => {
  it("creates, lists, updates and deletes a check, resyncing the org stream each time", async () => {
    const created = await newCheck();
    expect(created).toMatchObject({ version: 1, enabled: true, protocol: "http" });
    resynced(orgA);

    const listed = await run(z.array(checkSchema), "monitoring.checks.list", ownerA);
    expect(idsOf(listed)).toContain(created.id);

    const updated = await run(checkSchema, "monitoring.checks.update", ownerA, {
      id: created.id,
      version: created.version,
      name: "Renamed",
      enabled: false,
    });
    expect(updated).toMatchObject({ name: "Renamed", enabled: false, version: 2 });
    // A PATCH names what it changes: everything else is untouched.
    expect(updated.target).toBe(created.target);

    const removed = await call("monitoring.checks.delete", ownerA, {
      id: created.id,
      version: updated.version,
    });
    expect(removed).toEqual({ kind: "ok", output: { id: created.id } });
    const after = await run(z.array(checkSchema), "monitoring.checks.list", ownerA);
    expect(idsOf(after)).not.toContain(created.id);
  });

  it("lists in a stable order: oldest first, id as the tiebreaker", async () => {
    const a = await newCheck();
    const b = await newCheck();
    const ids = idsOf(await run(z.array(checkSchema), "monitoring.checks.list", ownerA));
    expect(ids.indexOf(a.id)).toBeLessThan(ids.indexOf(b.id));
  });

  it("refuses a target that does not suit the protocol, with the field's own message", async () => {
    const outcome = await call("monitoring.checks.create", ownerA, {
      name: "Bad",
      protocol: "http",
      target: "shop.example.com",
      intervalSeconds: 60,
      timeoutMs: 10_000,
    });
    expect(outcome).toMatchObject({ kind: "refused", code: "BAD_REQUEST", status: 400 });
    expect(JSON.stringify(outcome)).toContain("Enter a full URL starting with http");
  });

  it("judges a PATCH against the stored value of the field it does not change", async () => {
    const check = await newCheck();
    // http -> tcp with the stored URL as the target is not a TCP target.
    expect(
      await call("monitoring.checks.update", ownerA, {
        id: check.id,
        version: check.version,
        protocol: "tcp",
      }),
    ).toMatchObject({ kind: "refused", code: "BAD_REQUEST", status: 400 });
    // A timeout longer than the stored interval.
    expect(
      await call("monitoring.checks.update", ownerA, {
        id: check.id,
        version: check.version,
        timeoutMs: 60_001,
      }),
    ).toMatchObject({ kind: "refused", status: 400 });
    // Re-read: nothing moved.
    const [after] = (await run(z.array(checkSchema), "monitoring.checks.list", ownerA)).filter(
      (c) => c.id === check.id,
    );
    expect(after).toMatchObject({ protocol: "http", version: 1 });
  });

  it("answers another organization's check by id with NOT_FOUND and leaves it alone", async () => {
    const check = await newCheck();
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.checks.update", ownerB, {
        id: check.id,
        version: check.version,
        name: "Hijacked",
      }),
    ).toEqual(NOT_FOUND);
    expect(await call("monitoring.checks.delete", ownerB, { id: check.id, version: 1 })).toEqual(
      NOT_FOUND,
    );
    notResynced();
    expect(idsOf(await run(z.array(checkSchema), "monitoring.checks.list", ownerB))).not.toContain(
      check.id,
    );
    const [mine] = (await run(z.array(checkSchema), "monitoring.checks.list", ownerA)).filter(
      (c) => c.id === check.id,
    );
    expect(mine).toMatchObject({ name: check.name, version: 1 });
  });

  it("refuses an actor whose organization is not the request's with FORBIDDEN, not CONFLICT", async () => {
    expect(await call("monitoring.checks.list", strayKey)).toEqual(FORBIDDEN);
    expect(
      await call("monitoring.checks.create", strayKey, {
        name: "x",
        protocol: "dns",
        target: "example.com",
        intervalSeconds: 60,
        timeoutMs: 1000,
      }),
    ).toEqual(FORBIDDEN);
    notResynced();
  });

  it("lets a member read and write checks", async () => {
    const created = await newCheck(memberA);
    expect(idsOf(await run(z.array(checkSchema), "monitoring.checks.list", memberA))).toContain(
      created.id,
    );
  });

  it("holds a read-scoped key to reads, and shows no change after the denial", async () => {
    const before = await run(z.array(checkSchema), "monitoring.checks.list", readScopeKeyA);
    expect(
      await call("monitoring.checks.create", readScopeKeyA, {
        name: "Denied",
        protocol: "dns",
        target: "example.com",
        intervalSeconds: 60,
        timeoutMs: 1000,
      }),
    ).toEqual(FORBIDDEN);
    notResynced();
    const after = await run(z.array(checkSchema), "monitoring.checks.list", readScopeKeyA);
    expect(after).toEqual(before);
  });

  it("refuses a read-only key a write, and a key with no monitoring scope everything", async () => {
    const check = await newCheck();
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.checks.update", readOnlyKeyA, {
        id: check.id,
        version: 1,
        enabled: false,
      }),
    ).toEqual(FORBIDDEN);
    expect(await call("monitoring.checks.list", readOnlyKeyA)).toMatchObject({ kind: "ok" });
    expect(await call("monitoring.checks.list", otherScopeKeyA)).toEqual(FORBIDDEN);
    notResynced();
    const [after] = (await run(z.array(checkSchema), "monitoring.checks.list", ownerA)).filter(
      (c) => c.id === check.id,
    );
    expect(after).toMatchObject({ enabled: true, version: 1 });
  });

  it("lets a full-access key write checks", async () => {
    const created = await newCheck(keyA);
    expect(created.version).toBe(1);
  });

  it("refuses a stale version with CONFLICT on update and delete, and keeps the first write", async () => {
    const check = await newCheck();
    const first = await run(checkSchema, "monitoring.checks.update", ownerA, {
      id: check.id,
      version: 1,
      name: "First writer",
    });
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.checks.update", memberA, {
        id: check.id,
        version: 1,
        name: "Second writer",
      }),
    ).toEqual(CONFLICT);
    expect(await call("monitoring.checks.delete", memberA, { id: check.id, version: 1 })).toEqual(
      CONFLICT,
    );
    notResynced();
    const [after] = (await run(z.array(checkSchema), "monitoring.checks.list", ownerA)).filter(
      (c) => c.id === check.id,
    );
    expect(after).toMatchObject({ name: "First writer", version: first.version });
  });
});

// ─── Status pages ─────────────────────────────────────────────────────────

describe("monitoring.statusPages", () => {
  it("creates a private, unpublished page by default, normalises the slug, and lists it", async () => {
    const slug = `Mixed-${uniq()}`;
    const page = await run(statusPageSchema, "monitoring.statusPages.create", ownerA, {
      name: "Acme",
      slug,
    });
    expect(page).toMatchObject({
      slug: slug.toLowerCase(),
      visibility: "private",
      publishedAt: null,
      version: 1,
    });
    resynced(orgA);
    const list = await run(
      z.array(statusPageListItemSchema),
      "monitoring.statusPages.list",
      memberA,
    );
    expect(list.find((p) => p.id === page.id)).toMatchObject({ componentCount: 0, domainCount: 0 });
  });

  it("refuses a malformed slug with a message, and a taken slug with CONFLICT, per organization", async () => {
    expect(
      await call("monitoring.statusPages.create", ownerA, { name: "x", slug: "Bad Slug!" }),
    ).toMatchObject({ kind: "refused", code: "BAD_REQUEST", status: 400 });
    const page = await newPage();
    expect(
      await call("monitoring.statusPages.create", ownerA, { name: "again", slug: page.slug }),
    ).toEqual(CONFLICT);
    // The same slug is free in another organization.
    expect(
      await call("monitoring.statusPages.create", ownerB, { name: "mine", slug: page.slug }),
    ).toMatchObject({ kind: "ok" });
  });

  it("gets a page with its components and domains, and updates it per record", async () => {
    const page = await newPage();
    const component = await newComponent(page.id);
    await run(statusPageDomainSchema, "monitoring.statusPages.domains.add", ownerA, {
      statusPageId: page.id,
      hostname: `status-${uniq()}.example.com`,
    });
    const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", memberA, {
      id: page.id,
    });
    expect(idsOf(detail.components)).toEqual([component.id]);
    expect(detail.domains).toHaveLength(1);

    const updated = await run(statusPageSchema, "monitoring.statusPages.update", memberA, {
      id: page.id,
      version: page.version,
      name: "Renamed page",
      accent: "#112233",
    });
    expect(updated).toMatchObject({ name: "Renamed page", accent: "#112233", version: 2 });
  });

  it("answers another organization's page by id with NOT_FOUND on every read and write", async () => {
    const page = await newPage();
    const component = await newComponent(page.id);
    vi.mocked(publishOrgEvent).mockClear();
    for (const [name, input] of [
      ["monitoring.statusPages.get", { id: page.id }],
      ["monitoring.statusPages.update", { id: page.id, version: 1, name: "x" }],
      ["monitoring.statusPages.delete", { id: page.id, version: 1 }],
      ["monitoring.statusPages.publish", { id: page.id, version: 1 }],
      ["monitoring.statusPages.unpublish", { id: page.id, version: 1 }],
      ["monitoring.statusPages.components.create", { statusPageId: page.id, name: "x" }],
      ["monitoring.statusPages.components.update", { id: component.id, version: 1, name: "x" }],
      ["monitoring.statusPages.components.delete", { id: component.id, version: 1 }],
      ["monitoring.statusPages.domains.add", { statusPageId: page.id, hostname: "a.example.com" }],
      ["monitoring.statusPages.subscribers.list", { statusPageId: page.id }],
      ["monitoring.statusPages.subscribers.add", { statusPageId: page.id, email: "a@example.com" }],
    ] as const) {
      expect(await call(name, ownerB, input), name).toEqual(NOT_FOUND);
    }
    notResynced();
    // Re-read as the owner: untouched.
    const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
      id: page.id,
    });
    expect(detail).toMatchObject({ name: page.name, version: 1, publishedAt: null });
    expect(idsOf(detail.components)).toEqual([component.id]);
  });

  describe("publishing", () => {
    it("lets an owner publish a public page and unpublish it again", async () => {
      const page = await newPage();
      const published = await run(statusPageSchema, "monitoring.statusPages.publish", ownerA, {
        id: page.id,
        version: page.version,
      });
      expect(published.publishedAt).not.toBeNull();
      resynced(orgA);
      const unpublished = await run(statusPageSchema, "monitoring.statusPages.unpublish", ownerA, {
        id: page.id,
        version: published.version,
      });
      expect(unpublished.publishedAt).toBeNull();
      expect(unpublished.version).toBe(published.version + 1);
    });

    it("refuses to publish a private page with 412, and says so", async () => {
      const page = await newPage(ownerA, { visibility: "private" });
      expect(
        await call("monitoring.statusPages.publish", ownerA, { id: page.id, version: 1 }),
      ).toMatchObject({ kind: "refused", code: "PRECONDITION_FAILED", status: 412 });
    });

    it("keeps a member and every API key off publish and unpublish, and the page unpublished", async () => {
      const page = await newPage();
      vi.mocked(publishOrgEvent).mockClear();
      for (const actor of [memberA, keyA, readScopeKeyA, readOnlyKeyA, otherScopeKeyA]) {
        expect(
          await call("monitoring.statusPages.publish", actor, { id: page.id, version: 1 }),
        ).toEqual(FORBIDDEN);
      }
      notResynced();
      const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
        id: page.id,
      });
      expect(detail).toMatchObject({ publishedAt: null, version: 1 });

      // Same for taking a published page down.
      const live = await run(statusPageSchema, "monitoring.statusPages.publish", ownerA, {
        id: page.id,
        version: 1,
      });
      for (const actor of [memberA, keyA]) {
        expect(
          await call("monitoring.statusPages.unpublish", actor, {
            id: page.id,
            version: live.version,
          }),
        ).toEqual(FORBIDDEN);
      }
      const still = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
        id: page.id,
      });
      expect(still.publishedAt).not.toBeNull();
    });

    it("refuses a stale version with CONFLICT, and does not publish", async () => {
      const page = await newPage();
      await run(statusPageSchema, "monitoring.statusPages.update", ownerA, {
        id: page.id,
        version: 1,
        name: "Edited meanwhile",
      });
      expect(
        await call("monitoring.statusPages.publish", ownerA, { id: page.id, version: 1 }),
      ).toEqual(CONFLICT);
      const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
        id: page.id,
      });
      expect(detail.publishedAt).toBeNull();
    });

    it("unpublishes a page when it is made private", async () => {
      const page = await newPage();
      const live = await run(statusPageSchema, "monitoring.statusPages.publish", ownerA, {
        id: page.id,
        version: 1,
      });
      const hidden = await run(statusPageSchema, "monitoring.statusPages.update", memberA, {
        id: page.id,
        version: live.version,
        visibility: "private",
      });
      expect(hidden).toMatchObject({ visibility: "private", publishedAt: null });
    });
  });

  it("refuses a stale version on update and delete with CONFLICT, and keeps the first write", async () => {
    const page = await newPage();
    await run(statusPageSchema, "monitoring.statusPages.update", ownerA, {
      id: page.id,
      version: 1,
      name: "First",
    });
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.statusPages.update", memberA, {
        id: page.id,
        version: 1,
        name: "Late",
      }),
    ).toEqual(CONFLICT);
    expect(
      await call("monitoring.statusPages.delete", memberA, { id: page.id, version: 1 }),
    ).toEqual(CONFLICT);
    notResynced();
    const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
      id: page.id,
    });
    expect(detail.name).toBe("First");
  });

  it("answers a slug taken by another page on update with CONFLICT", async () => {
    const a = await newPage();
    const b = await newPage();
    expect(
      await call("monitoring.statusPages.update", ownerA, {
        id: b.id,
        version: 1,
        slug: a.slug,
      }),
    ).toEqual(CONFLICT);
  });

  it("deletes a page with its parts, by version", async () => {
    const page = await newPage();
    await newComponent(page.id);
    expect(
      await call("monitoring.statusPages.delete", ownerA, { id: page.id, version: page.version }),
    ).toEqual({ kind: "ok", output: { id: page.id } });
    expect(await call("monitoring.statusPages.get", ownerA, { id: page.id })).toEqual(NOT_FOUND);
  });

  it("refuses an API key with no monitoring scope, and a read-only key a write", async () => {
    expect(await call("monitoring.statusPages.list", otherScopeKeyA)).toEqual(FORBIDDEN);
    expect(
      await call("monitoring.statusPages.create", readOnlyKeyA, { name: "x", slug: `s-${uniq()}` }),
    ).toEqual(FORBIDDEN);
    expect(await call("monitoring.statusPages.list", readScopeKeyA)).toMatchObject({ kind: "ok" });
  });

  describe("components", () => {
    it("appends at the end, binds a check, moves, edits and deletes by version", async () => {
      const page = await newPage();
      const check = await newCheck();
      const first = await newComponent(page.id, ownerA, { checkId: check.id });
      const second = await newComponent(page.id);
      const third = await newComponent(page.id);
      expect([first.position, second.position, third.position]).toEqual([0, 1, 2]);
      expect(first.checkId).toBe(check.id);

      const moved = await run(
        statusPageComponentSchema,
        "monitoring.statusPages.components.update",
        memberA,
        { id: third.id, version: third.version, position: 0 },
      );
      expect(moved.position).toBe(0);
      const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
        id: page.id,
      });
      expect(idsOf(detail.components)).toEqual([third.id, first.id, second.id]);
      expect(detail.components.map((c) => c.position)).toEqual([0, 1, 2]);

      const unbound = await run(
        statusPageComponentSchema,
        "monitoring.statusPages.components.update",
        ownerA,
        { id: first.id, version: first.version, checkId: null, name: "Unbound" },
      );
      expect(unbound).toMatchObject({ checkId: null, name: "Unbound" });

      expect(
        await call("monitoring.statusPages.components.delete", ownerA, {
          id: second.id,
          version: second.version,
        }),
      ).toEqual({ kind: "ok", output: { id: second.id } });
    });

    it("refuses a check from another organization with FORBIDDEN, on create and on update", async () => {
      const page = await newPage();
      const foreignCheck = await newCheck(ownerB);
      const component = await newComponent(page.id);
      vi.mocked(publishOrgEvent).mockClear();
      expect(
        await call("monitoring.statusPages.components.create", ownerA, {
          statusPageId: page.id,
          name: "Bound to a stranger",
          checkId: foreignCheck.id,
        }),
      ).toEqual(FORBIDDEN);
      expect(
        await call("monitoring.statusPages.components.update", ownerA, {
          id: component.id,
          version: component.version,
          checkId: foreignCheck.id,
        }),
      ).toEqual(FORBIDDEN);
      notResynced();
      const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
        id: page.id,
      });
      expect(detail.components).toHaveLength(1);
      expect(detail.components[0]).toMatchObject({ checkId: null, version: 1 });
    });

    it("refuses a check that does not exist with FORBIDDEN too (no way to tell the two apart)", async () => {
      const page = await newPage();
      expect(
        await call("monitoring.statusPages.components.create", ownerA, {
          statusPageId: page.id,
          name: "Ghost",
          checkId: createId(ID_PREFIX.healthCheck),
        }),
      ).toEqual(FORBIDDEN);
    });

    it("refuses a stale version with CONFLICT on update and delete", async () => {
      const page = await newPage();
      const component = await newComponent(page.id);
      await run(statusPageComponentSchema, "monitoring.statusPages.components.update", ownerA, {
        id: component.id,
        version: 1,
        name: "First",
      });
      expect(
        await call("monitoring.statusPages.components.update", memberA, {
          id: component.id,
          version: 1,
          name: "Late",
        }),
      ).toEqual(CONFLICT);
      expect(
        await call("monitoring.statusPages.components.delete", memberA, {
          id: component.id,
          version: 1,
        }),
      ).toEqual(CONFLICT);
      const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
        id: page.id,
      });
      expect(detail.components[0]?.name).toBe("First");
    });

    it("refuses an empty name with a message", async () => {
      const page = await newPage();
      const outcome = await call("monitoring.statusPages.components.create", ownerA, {
        statusPageId: page.id,
        name: "   ",
      });
      expect(outcome).toMatchObject({ kind: "refused", code: "BAD_REQUEST" });
      expect(JSON.stringify(outcome)).toContain("Give the component a name.");
    });
  });

  describe("domains", () => {
    it("adds a normalised hostname and removes it", async () => {
      const page = await newPage();
      const host = `Status-${uniq()}.Example.com`;
      const domain = await run(
        statusPageDomainSchema,
        "monitoring.statusPages.domains.add",
        memberA,
        {
          statusPageId: page.id,
          hostname: host,
        },
      );
      expect(domain).toMatchObject({ hostname: host.toLowerCase(), verifiedAt: null });
      expect(
        await call("monitoring.statusPages.domains.remove", memberA, { id: domain.id }),
      ).toEqual({ kind: "ok", output: { id: domain.id } });
    });

    it("keeps a hostname unique across the whole install, CONFLICT for the second claimant", async () => {
      const mine = await newPage(ownerA);
      const theirs = await newPage(ownerB);
      const host = `shared-${uniq()}.example.com`;
      await run(statusPageDomainSchema, "monitoring.statusPages.domains.add", ownerA, {
        statusPageId: mine.id,
        hostname: host,
      });
      expect(
        await call("monitoring.statusPages.domains.add", ownerB, {
          statusPageId: theirs.id,
          hostname: host,
        }),
      ).toEqual(CONFLICT);
      // The first claim stands.
      const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
        id: mine.id,
      });
      expect(detail.domains.map((d) => d.hostname)).toEqual([host]);
    });

    it("refuses a URL where a hostname belongs, and removing another organization's domain", async () => {
      const page = await newPage();
      expect(
        await call("monitoring.statusPages.domains.add", ownerA, {
          statusPageId: page.id,
          hostname: "https://status.example.com/",
        }),
      ).toMatchObject({ kind: "refused", code: "BAD_REQUEST" });
      const domain = await run(
        statusPageDomainSchema,
        "monitoring.statusPages.domains.add",
        ownerA,
        {
          statusPageId: page.id,
          hostname: `own-${uniq()}.example.com`,
        },
      );
      vi.mocked(publishOrgEvent).mockClear();
      expect(
        await call("monitoring.statusPages.domains.remove", ownerB, { id: domain.id }),
      ).toEqual(NOT_FOUND);
      notResynced();
      const detail = await run(statusPageDetailSchema, "monitoring.statusPages.get", ownerA, {
        id: page.id,
      });
      expect(idsOf(detail.domains)).toEqual([domain.id]);
    });

    it("refuses a read-scoped key", async () => {
      const page = await newPage();
      expect(
        await call("monitoring.statusPages.domains.add", readScopeKeyA, {
          statusPageId: page.id,
          hostname: `denied-${uniq()}.example.com`,
        }),
      ).toEqual(FORBIDDEN);
    });
  });

  describe("subscribers (admin and owner only)", () => {
    it("lets an owner add, list and remove subscribers, with the address lowercased", async () => {
      const page = await newPage();
      const added = await run(
        statusPageSubscriberSchema,
        "monitoring.statusPages.subscribers.add",
        ownerA,
        { statusPageId: page.id, email: "Reader@Example.com" },
      );
      expect(added).toMatchObject({ email: "reader@example.com", confirmedAt: null });
      resynced(orgA);
      const listed = await run(
        z.array(statusPageSubscriberSchema),
        "monitoring.statusPages.subscribers.list",
        ownerA,
        { statusPageId: page.id },
      );
      expect(listed.map((s) => s.email)).toEqual(["reader@example.com"]);
      expect(
        await call("monitoring.statusPages.subscribers.remove", ownerA, { id: added.id }),
      ).toEqual({ kind: "ok", output: { id: added.id } });
    });

    it("refuses a duplicate address with CONFLICT and a malformed one with a message", async () => {
      const page = await newPage();
      await run(statusPageSubscriberSchema, "monitoring.statusPages.subscribers.add", ownerA, {
        statusPageId: page.id,
        email: "dup@example.com",
      });
      expect(
        await call("monitoring.statusPages.subscribers.add", ownerA, {
          statusPageId: page.id,
          email: "DUP@example.com",
        }),
      ).toEqual(CONFLICT);
      const bad = await call("monitoring.statusPages.subscribers.add", ownerA, {
        statusPageId: page.id,
        email: "nope",
      });
      expect(bad).toMatchObject({ kind: "refused", code: "BAD_REQUEST" });
      expect(JSON.stringify(bad)).toContain("Enter a valid email address.");
    });

    it("refuses a member and every API key all three procedures, and the list is unchanged after", async () => {
      const page = await newPage();
      const subscriber = await run(
        statusPageSubscriberSchema,
        "monitoring.statusPages.subscribers.add",
        ownerA,
        { statusPageId: page.id, email: "kept@example.com" },
      );
      vi.mocked(publishOrgEvent).mockClear();
      for (const actor of [memberA, keyA, readScopeKeyA, readOnlyKeyA, otherScopeKeyA]) {
        expect(
          await call("monitoring.statusPages.subscribers.list", actor, { statusPageId: page.id }),
        ).toEqual(FORBIDDEN);
        expect(
          await call("monitoring.statusPages.subscribers.add", actor, {
            statusPageId: page.id,
            email: "intruder@example.com",
          }),
        ).toEqual(FORBIDDEN);
        expect(
          await call("monitoring.statusPages.subscribers.remove", actor, { id: subscriber.id }),
        ).toEqual(FORBIDDEN);
      }
      notResynced();
      // Re-read as the owner after every denial.
      const listed = await run(
        z.array(statusPageSubscriberSchema),
        "monitoring.statusPages.subscribers.list",
        ownerA,
        { statusPageId: page.id },
      );
      expect(listed.map((s) => s.email)).toEqual(["kept@example.com"]);
    });

    it("never puts an address in anything a member can read", async () => {
      const page = await newPage();
      await run(statusPageSubscriberSchema, "monitoring.statusPages.subscribers.add", ownerA, {
        statusPageId: page.id,
        email: "private.reader@example.com",
      });
      const detail = await call("monitoring.statusPages.get", memberA, { id: page.id });
      const list = await call("monitoring.statusPages.list", memberA);
      expect(JSON.stringify(detail)).not.toContain("private.reader");
      expect(JSON.stringify(list)).not.toContain("private.reader");
    });

    it("answers another organization's page and subscriber with NOT_FOUND", async () => {
      const page = await newPage();
      const subscriber = await run(
        statusPageSubscriberSchema,
        "monitoring.statusPages.subscribers.add",
        ownerA,
        { statusPageId: page.id, email: "scoped@example.com" },
      );
      expect(
        await call("monitoring.statusPages.subscribers.list", ownerB, { statusPageId: page.id }),
      ).toEqual(NOT_FOUND);
      expect(
        await call("monitoring.statusPages.subscribers.remove", ownerB, { id: subscriber.id }),
      ).toEqual(NOT_FOUND);
      const listed = await run(
        z.array(statusPageSubscriberSchema),
        "monitoring.statusPages.subscribers.list",
        ownerA,
        { statusPageId: page.id },
      );
      expect(idsOf(listed)).toEqual([subscriber.id]);
    });
  });
});

// ─── Incidents ────────────────────────────────────────────────────────────

describe("monitoring.incidents", () => {
  it("opens an incident with its first update, appends to the timeline, resolves and reopens", async () => {
    const page = await newPage();
    const component = await newComponent(page.id);
    const opened = await newIncident([component.id], memberA);
    expect(opened).toMatchObject({ status: "investigating", resolvedAt: null, version: 1 });
    expect(opened.componentIds).toEqual([component.id]);
    expect(opened.updates.map((u) => [u.status, u.message])).toEqual([
      ["investigating", "We are looking into it."],
    ]);
    resynced(orgA);

    const identified = await run(incidentDetailSchema, "monitoring.incidents.addUpdate", ownerA, {
      incidentId: opened.id,
      version: opened.version,
      status: "identified",
      message: "A bad deploy.",
    });
    expect(identified).toMatchObject({ status: "identified", version: 2, resolvedAt: null });

    const resolved = await run(incidentDetailSchema, "monitoring.incidents.addUpdate", ownerA, {
      incidentId: opened.id,
      version: identified.version,
      status: "resolved",
      message: "Rolled back.",
    });
    expect(resolved.resolvedAt).not.toBeNull();

    const reopened = await run(incidentDetailSchema, "monitoring.incidents.addUpdate", ownerA, {
      incidentId: opened.id,
      version: resolved.version,
      status: "monitoring",
      message: "It is back.",
    });
    expect(reopened.resolvedAt).toBeNull();
    // One row per update, oldest first, each with its own id.
    expect(reopened.updates.map((u) => u.status)).toEqual([
      "investigating",
      "identified",
      "resolved",
      "monitoring",
    ]);
    expect(new Set(idsOf(reopened.updates)).size).toBe(4);
  });

  it("lists newest first and reads one by id", async () => {
    const older = await newIncident([]);
    const newer = await newIncident([]);
    const listed = await run(
      z.array(incidentDetailSchema.omit({ updates: true })),
      "monitoring.incidents.list",
      memberA,
    );
    const ids = idsOf(listed);
    expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id));
    expect(
      await run(incidentDetailSchema, "monitoring.incidents.get", memberA, { id: older.id }),
    ).toMatchObject({ id: older.id });
  });

  it("edits the header: title, postmortem and affected components", async () => {
    const page = await newPage();
    const a = await newComponent(page.id);
    const b = await newComponent(page.id);
    const opened = await newIncident([a.id]);
    const edited = await run(incidentDetailSchema, "monitoring.incidents.update", ownerA, {
      id: opened.id,
      version: opened.version,
      title: "Checkout is slow",
      postmortem: "Internal notes.",
      componentIds: [b.id],
    });
    expect(edited).toMatchObject({
      title: "Checkout is slow",
      postmortem: "Internal notes.",
      version: 2,
    });
    expect(edited.componentIds).toEqual([b.id]);
    // The timeline is not touched by a header edit.
    expect(edited.updates).toHaveLength(1);
  });

  it("refuses an empty update and an unknown status with a message", async () => {
    const opened = await newIncident([]);
    const empty = await call("monitoring.incidents.addUpdate", ownerA, {
      incidentId: opened.id,
      version: 1,
      status: "identified",
      message: "  ",
    });
    expect(empty).toMatchObject({ kind: "refused", code: "BAD_REQUEST" });
    expect(JSON.stringify(empty)).toContain("Write the update your readers will see.");
    expect(
      await call("monitoring.incidents.addUpdate", ownerA, {
        incidentId: opened.id,
        version: 1,
        status: "exploded",
        message: "x",
      }),
    ).toMatchObject({ kind: "refused", code: "BAD_REQUEST" });
    const after = await run(incidentDetailSchema, "monitoring.incidents.get", ownerA, {
      id: opened.id,
    });
    expect(after.updates).toHaveLength(1);
  });

  it("refuses a component from another organization with FORBIDDEN, and creates nothing", async () => {
    const theirPage = await newPage(ownerB);
    const theirComponent = await newComponent(theirPage.id, ownerB);
    const before = await run(
      z.array(z.object({ id: z.string() })),
      "monitoring.incidents.list",
      ownerA,
    );
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.incidents.create", ownerA, {
        title: "Borrowed",
        message: "x",
        componentIds: [theirComponent.id],
      }),
    ).toEqual(FORBIDDEN);
    const mine = await newIncident([]);
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.incidents.update", ownerA, {
        id: mine.id,
        version: mine.version,
        componentIds: [theirComponent.id],
      }),
    ).toEqual(FORBIDDEN);
    notResynced();
    const after = await run(
      z.array(z.object({ id: z.string() })),
      "monitoring.incidents.list",
      ownerA,
    );
    expect(after).toHaveLength(before.length + 1);
    expect(
      (await run(incidentDetailSchema, "monitoring.incidents.get", ownerA, { id: mine.id }))
        .componentIds,
    ).toEqual([]);
  });

  it("answers another organization's incident by id with NOT_FOUND on every procedure", async () => {
    const opened = await newIncident([]);
    vi.mocked(publishOrgEvent).mockClear();
    for (const [name, input] of [
      ["monitoring.incidents.get", { id: opened.id }],
      ["monitoring.incidents.update", { id: opened.id, version: 1, title: "x" }],
      [
        "monitoring.incidents.addUpdate",
        { incidentId: opened.id, version: 1, status: "resolved", message: "x" },
      ],
      ["monitoring.incidents.delete", { id: opened.id, version: 1 }],
    ] as const) {
      expect(await call(name, ownerB, input), name).toEqual(NOT_FOUND);
    }
    notResynced();
    const after = await run(incidentDetailSchema, "monitoring.incidents.get", ownerA, {
      id: opened.id,
    });
    expect(after).toMatchObject({ status: "investigating", version: 1 });
    expect(after.updates).toHaveLength(1);
  });

  it("refuses a stale version with CONFLICT everywhere, and the timeline keeps only the first update", async () => {
    const opened = await newIncident([]);
    await run(incidentDetailSchema, "monitoring.incidents.addUpdate", ownerA, {
      incidentId: opened.id,
      version: 1,
      status: "identified",
      message: "First.",
    });
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.incidents.addUpdate", memberA, {
        incidentId: opened.id,
        version: 1,
        status: "resolved",
        message: "Late.",
      }),
    ).toEqual(CONFLICT);
    expect(
      await call("monitoring.incidents.update", memberA, {
        id: opened.id,
        version: 1,
        title: "Late",
      }),
    ).toEqual(CONFLICT);
    expect(
      await call("monitoring.incidents.delete", memberA, { id: opened.id, version: 1 }),
    ).toEqual(CONFLICT);
    notResynced();
    const after = await run(incidentDetailSchema, "monitoring.incidents.get", ownerA, {
      id: opened.id,
    });
    expect(after.status).toBe("identified");
    expect(after.updates.map((u) => u.message)).toEqual(["We are looking into it.", "First."]);
  });

  it("deletes an incident with its timeline, by version", async () => {
    const opened = await newIncident([]);
    expect(
      await call("monitoring.incidents.delete", ownerA, { id: opened.id, version: opened.version }),
    ).toEqual({ kind: "ok", output: { id: opened.id } });
    expect(await call("monitoring.incidents.get", ownerA, { id: opened.id })).toEqual(NOT_FOUND);
  });

  it("lets a full-access key work incidents, a read-scoped key only read them, and re-reads clean", async () => {
    const opened = await newIncident([], keyA);
    expect(await call("monitoring.incidents.list", readScopeKeyA)).toMatchObject({ kind: "ok" });
    expect(
      await call("monitoring.incidents.addUpdate", readScopeKeyA, {
        incidentId: opened.id,
        version: 1,
        status: "resolved",
        message: "Denied.",
      }),
    ).toEqual(FORBIDDEN);
    expect(
      await call("monitoring.incidents.create", readOnlyKeyA, { title: "x", message: "y" }),
    ).toEqual(FORBIDDEN);
    expect(await call("monitoring.incidents.list", otherScopeKeyA)).toEqual(FORBIDDEN);
    expect(await call("monitoring.incidents.get", strayKey, { id: opened.id })).toEqual(FORBIDDEN);
    const after = await run(incidentDetailSchema, "monitoring.incidents.get", ownerA, {
      id: opened.id,
    });
    expect(after).toMatchObject({ status: "investigating", version: 1 });
  });
});

// ─── Maintenance ──────────────────────────────────────────────────────────

describe("monitoring.maintenance", () => {
  it("schedules, lists newest first, updates and deletes a window", async () => {
    const page = await newPage();
    const component = await newComponent(page.id);
    const window = await newWindow([component.id], memberA);
    expect(window).toMatchObject({ version: 1, componentIds: [component.id] });
    resynced(orgA);
    const later = await run(maintenanceWindowSchema, "monitoring.maintenance.create", ownerA, {
      title: "Later",
      startsAt: "2100-01-01T10:00:00.000Z",
      endsAt: "2100-01-01T11:00:00.000Z",
    });
    const listed = idsOf(
      await run(z.array(maintenanceWindowSchema), "monitoring.maintenance.list", memberA),
    );
    expect(listed.indexOf(later.id)).toBeLessThan(listed.indexOf(window.id));

    const moved = await run(maintenanceWindowSchema, "monitoring.maintenance.update", ownerA, {
      id: window.id,
      version: window.version,
      title: "Moved",
      endsAt: "2099-11-01T12:00:00.000Z",
      componentIds: [],
    });
    expect(moved).toMatchObject({ title: "Moved", version: 2, componentIds: [] });
    expect(
      await call("monitoring.maintenance.delete", ownerA, {
        id: window.id,
        version: moved.version,
      }),
    ).toEqual({ kind: "ok", output: { id: window.id } });
  });

  it("refuses a window that ends before it starts, on create and on a one-sided update", async () => {
    const created = await call("monitoring.maintenance.create", ownerA, {
      title: "Backwards",
      startsAt: "2099-11-01T11:00:00.000Z",
      endsAt: "2099-11-01T10:00:00.000Z",
    });
    expect(created).toMatchObject({ kind: "refused", code: "BAD_REQUEST" });
    expect(JSON.stringify(created)).toContain("The window must end after it starts.");

    const window = await newWindow([]);
    // Moving only the start past the stored end still inverts the window.
    expect(
      await call("monitoring.maintenance.update", ownerA, {
        id: window.id,
        version: window.version,
        startsAt: "2099-11-01T12:00:00.000Z",
      }),
    ).toMatchObject({ kind: "refused", code: "BAD_REQUEST", status: 400 });
    const [after] = (
      await run(z.array(maintenanceWindowSchema), "monitoring.maintenance.list", ownerA)
    ).filter((w) => w.id === window.id);
    expect(after).toMatchObject({ startsAt: window.startsAt, version: 1 });
  });

  it("refuses a component from another organization with FORBIDDEN", async () => {
    const theirPage = await newPage(ownerB);
    const theirComponent = await newComponent(theirPage.id, ownerB);
    expect(
      await call("monitoring.maintenance.create", ownerA, {
        title: "Borrowed",
        startsAt: "2099-11-01T10:00:00.000Z",
        endsAt: "2099-11-01T11:00:00.000Z",
        componentIds: [theirComponent.id],
      }),
    ).toEqual(FORBIDDEN);
    const mine = await newWindow([]);
    expect(
      await call("monitoring.maintenance.update", ownerA, {
        id: mine.id,
        version: 1,
        componentIds: [theirComponent.id],
      }),
    ).toEqual(FORBIDDEN);
    const [after] = (
      await run(z.array(maintenanceWindowSchema), "monitoring.maintenance.list", ownerA)
    ).filter((w) => w.id === mine.id);
    expect(after).toMatchObject({ componentIds: [], version: 1 });
  });

  it("answers another organization's window by id with NOT_FOUND", async () => {
    const window = await newWindow([]);
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.maintenance.update", ownerB, {
        id: window.id,
        version: 1,
        title: "x",
      }),
    ).toEqual(NOT_FOUND);
    expect(
      await call("monitoring.maintenance.delete", ownerB, { id: window.id, version: 1 }),
    ).toEqual(NOT_FOUND);
    notResynced();
    expect(
      idsOf(await run(z.array(maintenanceWindowSchema), "monitoring.maintenance.list", ownerB)),
    ).not.toContain(window.id);
  });

  it("refuses a stale version with CONFLICT, and keeps the first write", async () => {
    const window = await newWindow([]);
    await run(maintenanceWindowSchema, "monitoring.maintenance.update", ownerA, {
      id: window.id,
      version: 1,
      title: "First",
    });
    vi.mocked(publishOrgEvent).mockClear();
    expect(
      await call("monitoring.maintenance.update", memberA, {
        id: window.id,
        version: 1,
        title: "Late",
      }),
    ).toEqual(CONFLICT);
    expect(
      await call("monitoring.maintenance.delete", memberA, { id: window.id, version: 1 }),
    ).toEqual(CONFLICT);
    notResynced();
    const [after] = (
      await run(z.array(maintenanceWindowSchema), "monitoring.maintenance.list", ownerA)
    ).filter((w) => w.id === window.id);
    expect(after?.title).toBe("First");
  });

  it("holds read-scoped, read-only and unrelated keys out of writes, and the list is unchanged after", async () => {
    const before = await run(
      z.array(maintenanceWindowSchema),
      "monitoring.maintenance.list",
      ownerA,
    );
    const input = {
      title: "Denied",
      startsAt: "2099-11-01T10:00:00.000Z",
      endsAt: "2099-11-01T11:00:00.000Z",
    };
    expect(await call("monitoring.maintenance.create", readScopeKeyA, input)).toEqual(FORBIDDEN);
    expect(await call("monitoring.maintenance.create", readOnlyKeyA, input)).toEqual(FORBIDDEN);
    expect(await call("monitoring.maintenance.create", otherScopeKeyA, input)).toEqual(FORBIDDEN);
    expect(await call("monitoring.maintenance.list", readScopeKeyA)).toMatchObject({ kind: "ok" });
    notResynced();
    const after = await run(
      z.array(maintenanceWindowSchema),
      "monitoring.maintenance.list",
      ownerA,
    );
    expect(after).toEqual(before);
  });
});

// ─── The public status endpoint's query ───────────────────────────────────

async function slugOf(organizationId: OrganizationId): Promise<string> {
  const [row] = await db
    .select({ slug: organization.slug })
    .from(organization)
    .where(eq(organization.id, organizationId));
  if (!row) throw new Error("organization has no row");
  return row.slug;
}

const daysAgo = (days: number) => sql`now() - make_interval(days => ${days})`;

describe("readPublicStatusPage", () => {
  async function seedPublicPage() {
    const orgSlug = await slugOf(orgA);
    const check = await newCheck(ownerA, { target: "https://internal.corp.example/secret-health" });
    const page = await newPage();
    const api = await newComponent(page.id, ownerA, { name: "API", checkId: check.id });
    const web = await newComponent(page.id, ownerA, { name: "Web" });
    const otherPage = await newPage();
    const hidden = await newComponent(otherPage.id, ownerA, { name: "Hidden other page" });
    await run(statusPageDomainSchema, "monitoring.statusPages.domains.add", ownerA, {
      statusPageId: page.id,
      hostname: `internal-${uniq()}.corp.example.com`,
    });
    await run(statusPageSubscriberSchema, "monitoring.statusPages.subscribers.add", ownerA, {
      statusPageId: page.id,
      email: "subscriber.secret@example.com",
    });
    return { orgSlug, check, page, api, web, hidden, otherPage };
  }

  it("serves nothing for an unknown organization, an unknown page, and a draft", async () => {
    const { orgSlug, page } = await seedPublicPage();
    expect(await readPublicStatusPage("no-such-org", page.slug)).toBeNull();
    expect(await readPublicStatusPage(orgSlug, "no-such-page")).toBeNull();
    // Public, but never published: a draft.
    expect(await readPublicStatusPage(orgSlug, page.slug)).toBeNull();
  });

  it("serves a published public page, and stops the moment it is unpublished or made private", async () => {
    const { orgSlug, page } = await seedPublicPage();
    const live = await run(statusPageSchema, "monitoring.statusPages.publish", ownerA, {
      id: page.id,
      version: page.version,
    });
    const served = await readPublicStatusPage(orgSlug, page.slug);
    expect(served).toMatchObject({ name: page.name, accent: page.accent });
    expect(served?.components.map((c) => c.name)).toEqual(["API", "Web"]);

    await run(statusPageSchema, "monitoring.statusPages.unpublish", ownerA, {
      id: page.id,
      version: live.version,
    });
    expect(await readPublicStatusPage(orgSlug, page.slug)).toBeNull();

    // Even a row forced to published + private (a bug elsewhere) is not served.
    await db
      .update(statusPage)
      .set({ visibility: "private", publishedAt: sql`now()` })
      .where(eq(statusPage.id, page.id));
    expect(await readPublicStatusPage(orgSlug, page.slug)).toBeNull();
  });

  it("does not serve one organization's page under another's slug", async () => {
    const { page } = await seedPublicPage();
    await run(statusPageSchema, "monitoring.statusPages.publish", ownerA, {
      id: page.id,
      version: page.version,
    });
    expect(await readPublicStatusPage(await slugOf(orgB), page.slug)).toBeNull();
  });

  it("carries no check target, domain, subscriber, postmortem, id of another page or org id", async () => {
    const { orgSlug, check, page, api, hidden, otherPage } = await seedPublicPage();
    const opened = await newIncident([api.id, hidden.id]);
    await run(incidentDetailSchema, "monitoring.incidents.update", ownerA, {
      id: opened.id,
      version: opened.version,
      postmortem: "INTERNAL-POSTMORTEM-TEXT",
    });
    await newWindow([api.id]);
    await run(statusPageSchema, "monitoring.statusPages.publish", ownerA, {
      id: page.id,
      version: page.version,
    });

    const served = await readPublicStatusPage(orgSlug, page.slug);
    expect(served).not.toBeNull();
    const body = JSON.stringify(served);
    for (const secret of [
      check.target,
      check.id,
      "corp.example.com",
      "subscriber.secret",
      "INTERNAL-POSTMORTEM-TEXT",
      hidden.id,
      "Hidden other page",
      otherPage.id,
      page.id,
      orgA,
      "postmortem",
      "organizationId",
    ]) {
      expect(body, secret).not.toContain(secret);
    }
    // The incident is there, on this page's component only.
    expect(served?.incidents).toHaveLength(1);
    expect(served?.incidents[0]?.componentIds).toEqual([api.id]);
    expect(served?.incidents[0]?.updates[0]?.message).toBe("We are looking into it.");
    expect(served?.maintenance).toHaveLength(1);
  });

  it("shows an incident only on pages that carry one of its components, and never another organization's", async () => {
    const { orgSlug, page, otherPage, hidden } = await seedPublicPage();
    await newIncident([hidden.id]);
    // An incident in org B on a component of B's own page.
    const theirPage = await newPage(ownerB);
    const theirComponent = await newComponent(theirPage.id, ownerB);
    await newIncident([theirComponent.id], ownerB);
    await run(statusPageSchema, "monitoring.statusPages.publish", ownerA, {
      id: page.id,
      version: page.version,
    });
    const served = await readPublicStatusPage(orgSlug, page.slug);
    expect(served?.incidents).toEqual([]);
    expect(otherPage.id).not.toBe(page.id);
  });

  it("keeps a resolved incident for 14 days and then drops it, and an open one regardless of age", async () => {
    const { orgSlug, api, page } = await seedPublicPage();
    const resolvedRecently = await newIncident([api.id]);
    const resolvedLongAgo = await newIncident([api.id]);
    const stillOpen = await newIncident([api.id]);
    await db
      .update(incident)
      .set({ status: "resolved", resolvedAt: daysAgo(3) })
      .where(eq(incident.id, resolvedRecently.id));
    await db
      .update(incident)
      .set({
        status: "resolved",
        resolvedAt: daysAgo(30),
        startedAt: daysAgo(31),
      })
      .where(eq(incident.id, resolvedLongAgo.id));
    await db
      .update(incident)
      .set({ startedAt: daysAgo(90) })
      .where(eq(incident.id, stillOpen.id));
    await run(statusPageSchema, "monitoring.statusPages.publish", ownerA, {
      id: page.id,
      version: page.version,
    });
    const served = await readPublicStatusPage(orgSlug, page.slug);
    const shown = served?.incidents.map((i) => i.id) ?? [];
    expect(shown).toContain(resolvedRecently.id);
    expect(shown).toContain(stillOpen.id);
    expect(shown).not.toContain(resolvedLongAgo.id);
  });
});

// ─── Every procedure has a gate ───────────────────────────────────────────

describe("every monitoring procedure", () => {
  it("refuses a caller with no monitoring scope, before it looks at the input", async () => {
    expect(procedures.size).toBe(29);
    for (const name of procedures.keys()) {
      expect(await call(name, otherScopeKeyA, {}), name).toEqual(FORBIDDEN);
    }
    notResynced();
  });

  it("refuses a stray organization's key, so none trusts the request's organization alone", async () => {
    for (const name of procedures.keys()) {
      expect(await call(name, strayKey, {}), name).toEqual(FORBIDDEN);
    }
  });

  it("keeps the two audience-facing tiers off every member and every key", async () => {
    const tiers = [...procedures.keys()].filter(
      (name) =>
        name.includes(".subscribers.") || name.endsWith(".publish") || name.endsWith(".unpublish"),
    );
    expect(tiers).toHaveLength(5);
    for (const name of tiers) {
      for (const actor of [memberA, keyA]) {
        expect(await call(name, actor, {}), name).toEqual(FORBIDDEN);
      }
    }
  });
});
