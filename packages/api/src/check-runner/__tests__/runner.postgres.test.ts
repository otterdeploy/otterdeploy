/** The runner on a real Postgres: scheduling, state, announcements and uptime. */
import type { OrganizationId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import {
  healthCheck,
  healthCheckState,
  maintenanceComponent,
  maintenanceWindow,
  statusPage,
  statusPageComponent,
} from "@otterdeploy/db/schema";
import { eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const emitted = vi.hoisted((): { events: { eventId: string; title: string }[] } => ({
  events: [],
}));
vi.mock("../../notifications/emit", () => ({
  emitPlatformEvent: async (event: { eventId: string; title: string }) => {
    emitted.events.push({ eventId: event.eventId, title: event.title });
  },
}));

import type { ProbeOutcome, ProbePolicy } from "../probe";

import { seedOrganization } from "../../__tests__/postgres-seed";
import { prepareWindow } from "../../health-data/__tests__/fixtures";
import { MINUTE, nowMs } from "../../health-data/model";
import { readPublicStatusPage } from "../../routers/monitoring/public";
import { deleteCheck, listChecks, updateCheck } from "../../routers/monitoring/queries-checks";
import { readUptime, recordRound } from "../history";
import { runRound } from "../index";
import { claimDueChecks, type DueCheck, settleRound } from "../state";
import { markMaintenance, rollUp } from "../upkeep";

const policy: ProbePolicy = { ownAddresses: [], allowAddresses: [] };
const UP: ProbeOutcome = { state: "up", latencyMs: 12, message: null };
const DOWN: ProbeOutcome = { state: "down", latencyMs: null, message: "Answered HTTP 503" };

let org: OrganizationId;
let n = 0;

async function seedCheck(): Promise<DueCheck> {
  const [row] = await db
    .insert(healthCheck)
    .values({
      organizationId: org,
      name: `shop-${++n}`,
      protocol: "http",
      target: "https://shop.example.com",
      intervalSeconds: 60,
      timeoutMs: 5_000,
    })
    .returning();
  if (!row) throw new Error("no check");
  await db.insert(healthCheckState).values({ checkId: row.id, nextRunAt: sql`now()` });
  return row;
}

/** One round whose attempts answer in order. */
const round = (check: DueCheck, ...answers: ProbeOutcome[]) => {
  const attempt = vi.fn(async () => answers.shift() ?? UP);
  return runRound(check, policy, { attempt, retryDelayMs: 0 }).then(() => attempt);
};
const stateOf = async (check: DueCheck) => {
  const [row] = await db
    .select()
    .from(healthCheckState)
    .where(eq(healthCheckState.checkId, check.id));
  return row;
};
const viewOf = async (check: DueCheck) =>
  (await listChecks({ organizationId: org })).find((c) => c.id === check.id);

beforeAll(async () => {
  await prepareWindow(nowMs());
  org = await seedOrganization("check-runner");
});
beforeEach(() => {
  emitted.events.length = 0;
});

describe("scheduling", () => {
  it("hands each due round to exactly one claimer, then waits an interval", async () => {
    const checks = [await seedCheck(), await seedCheck(), await seedCheck()];
    const claims = (await Promise.all([1, 2, 3, 4].map(() => claimDueChecks(50)))).flat();
    for (const check of checks) {
      expect(claims.filter((c) => c.id === check.id)).toHaveLength(1);
    }
    const again = await claimDueChecks(50);
    expect(again.some((c) => checks.some((x) => x.id === c.id))).toBe(false);
  });

  it("claims a check that has never run, and never a paused one", async () => {
    const fresh = await seedCheck();
    await db.delete(healthCheckState).where(eq(healthCheckState.checkId, fresh.id));
    const paused = await seedCheck();
    await db.update(healthCheck).set({ enabled: false }).where(eq(healthCheck.id, paused.id));
    const ids = (await claimDueChecks(50)).map((c) => c.id);
    expect(ids).toContain(fresh.id);
    expect(ids).not.toContain(paused.id);
  });
});

describe("a round", () => {
  it("does not believe one failure: the second attempt decides", async () => {
    const check = await seedCheck();
    const attempt = await round(check, DOWN, UP);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect((await stateOf(check))?.state).toBe("up");
    expect(emitted.events).toEqual([]);
  });

  it("announces going down once and coming back once", async () => {
    const check = await seedCheck();
    await round(check, UP);
    await round(check, DOWN, DOWN);
    await round(check, DOWN, DOWN);
    expect((await viewOf(check))?.status).toMatchObject({
      state: "down",
      message: "Answered HTTP 503",
    });
    await round(check, UP);
    await round(check, UP);
    expect(emitted.events.map((e) => e.eventId)).toEqual(["check.down", "check.recovered"]);
  });

  it("drops a result that belongs to an older version of the check", async () => {
    const check = await seedCheck();
    await updateCheck({ organizationId: org }, check.id, check.version, { name: "renamed" });
    expect(await settleRound(check, DOWN)).toBeNull();
    expect((await stateOf(check))?.state).toBe("unknown");
  });
});

describe("editing", () => {
  it("forgets the old target's state and runs again at once", async () => {
    const check = await seedCheck();
    await claimDueChecks(50);
    await round(check, DOWN, DOWN);
    const edited = await updateCheck({ organizationId: org }, check.id, check.version, {
      target: "https://other.example.com",
    });
    expect(edited).toMatchObject({ kind: "updated", row: { status: null } });
    expect((await claimDueChecks(50)).map((c) => c.id)).toContain(check.id);
  });

  it("deletes cleanly while a round is still out", async () => {
    const check = await seedCheck();
    await deleteCheck({ organizationId: org }, check.id, check.version);
    await round(check, DOWN, DOWN);
    expect(await stateOf(check)).toBeUndefined();
    expect(emitted.events).toEqual([]);
  });
});

async function bindToPage(check: DueCheck, slug: string) {
  const [page] = await db
    .insert(statusPage)
    .values({
      organizationId: org,
      slug,
      name: "Status",
      accent: "#315dd3",
      visibility: "public",
      publishedAt: sql`now()`,
    })
    .returning();
  if (!page) throw new Error("no page");
  const [component] = await db
    .insert(statusPageComponent)
    .values([
      { statusPageId: page.id, organizationId: org, name: "Shop", position: 0, checkId: check.id },
      { statusPageId: page.id, organizationId: org, name: "Office", position: 1 },
    ])
    .returning();
  if (!component) throw new Error("no component");
  return component;
}

describe("maintenance", () => {
  it("stays quiet during a window, and speaks up if the failure outlives it", async () => {
    const check = await seedCheck();
    const component = await bindToPage(check, "quiet");
    const [window] = await db
      .insert(maintenanceWindow)
      .values({
        organizationId: org,
        title: "Upgrade",
        startsAt: sql`now() - interval '1 minute'`,
        endsAt: sql`now() + interval '1 hour'`,
      })
      .returning();
    if (!window) throw new Error("no window");
    await db
      .insert(maintenanceComponent)
      .values({ maintenanceWindowId: window.id, componentId: component.id });
    await round(check, DOWN, DOWN);
    expect((await stateOf(check))?.state).toBe("down");
    expect(emitted.events).toEqual([]);

    await db
      .update(maintenanceWindow)
      .set({ endsAt: sql`now()` })
      .where(eq(maintenanceWindow.id, window.id));
    await round(check, DOWN, DOWN);
    expect(emitted.events.map((e) => e.eventId)).toEqual(["check.down"]);
  });
});

describe("uptime", () => {
  it("is the share of measured time that answered, across edits, without maintenance", async () => {
    const check = await seedCheck();
    const component = await bindToPage(check, "uptime");
    const end = nowMs();
    const start = end - 40 * MINUTE;
    // 40 rounds: 30 up, then 10 down, the last 5 of them in a window.
    for (let i = 0; i < 40; i++) {
      (await recordRound(check, i < 30 ? UP : DOWN, start + i * MINUTE)).unwrap();
    }
    const [window] = await db
      .insert(maintenanceWindow)
      .values({
        organizationId: org,
        title: "Upgrade",
        startsAt: sql`to_timestamp(${(start + 35 * MINUTE) / 1000})`,
        endsAt: sql`to_timestamp(${end / 1000}) + interval '1 hour'`,
      })
      .returning();
    if (!window) throw new Error("no window");
    await db
      .insert(maintenanceComponent)
      .values({ maintenanceWindowId: window.id, componentId: component.id });
    await markMaintenance();
    await markMaintenance();
    await rollUp();

    const uptime = (await readUptime([check.id], 30)).get(check.id);
    expect(uptime?.days).toHaveLength(30);
    expect(uptime?.percent).toBeGreaterThan(85.6);
    expect(uptime?.percent).toBeLessThan(85.8);
    expect(uptime?.days[0]).toMatchObject({ state: "unknown", percent: null });
    expect(uptime?.days.some((d) => d.state === "down")).toBe(true);

    const page = await readPublicStatusPage(await slugOf(org), "uptime");
    expect(page?.components).toMatchObject([
      { name: "Shop", live: { state: "unknown", uptime: { percent: uptime?.percent } } },
      { name: "Office", live: null },
    ]);
    expect(page?.components[0]?.live?.uptime.days).toHaveLength(90);
    // The reason and the target stay inside the organization.
    expect(JSON.stringify(page)).not.toMatch(/503|shop\.example\.com/);
  });
});

async function slugOf(id: OrganizationId): Promise<string> {
  const row = await db.query.organization.findFirst({ where: { id } });
  return row?.slug ?? "";
}
