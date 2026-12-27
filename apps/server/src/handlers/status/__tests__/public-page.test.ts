/**
 * The anonymous status route: what it answers for a page it may serve, for one
 * it may not, and for a slug that is not a slug. What may be served at all is
 * decided (and tested against Postgres) in @otterdeploy/api's
 * `readPublicStatusPage`; this proves the adapter around it.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";

const readPublicStatusPage = vi.fn();
vi.mock("@otterdeploy/api/routers/monitoring/public", () => ({ readPublicStatusPage }));

const { publicStatusPageHandler } = await import("../public-page");

const app = new Hono().get(
  "/api/public/status/:organizationSlug/:pageSlug",
  publicStatusPageHandler,
);

const page = {
  name: "Acme status",
  description: "",
  accent: "#315dd3",
  components: [{ id: "spc_1", name: "API" }],
  incidents: [],
  maintenance: [],
  publishedAt: "2026-10-12T21:00:00.000Z",
};

beforeEach(() => {
  readPublicStatusPage.mockReset();
});

describe("publicStatusPageHandler", () => {
  test("serves a page as JSON that no intermediary may cache", async () => {
    readPublicStatusPage.mockResolvedValueOnce(page);
    const res = await app.request("/api/public/status/acme/public");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(page);
    expect(readPublicStatusPage).toHaveBeenCalledWith("acme", "public");
  });

  test("answers a page it may not serve with a bare 404, also uncacheable", async () => {
    readPublicStatusPage.mockResolvedValueOnce(null);
    const res = await app.request("/api/public/status/acme/draft");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "status page unavailable" });
  });

  test("answers a malformed slug exactly like an unknown one, without a lookup", async () => {
    const malformed = await app.request("/api/public/status/acme/Not%20A%20Slug");
    readPublicStatusPage.mockResolvedValueOnce(null);
    const unknown = await app.request("/api/public/status/acme/nothing-here");
    expect(malformed.status).toBe(unknown.status);
    expect(await malformed.json()).toEqual(await unknown.json());
    expect(readPublicStatusPage).toHaveBeenCalledTimes(1);
  });
});
