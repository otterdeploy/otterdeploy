import { describe, expect, test } from "bun:test";

import { publicStatusPageSchema } from "./monitoring-public";

describe("publicStatusPageSchema", () => {
  const page = {
    name: "Acme status",
    description: "",
    accent: "#315dd3",
    components: [{ id: "spc_1", name: "API", live: null }],
    incidents: [],
    maintenance: [],
    publishedAt: "2026-10-12T21:00:00.000Z",
  };

  test("accepts the allowlisted shape", () => {
    expect(publicStatusPageSchema.safeParse(page).success).toBe(true);
  });

  test("refuses an extra top-level field, so a leak fails the parse instead of shipping", () => {
    expect(publicStatusPageSchema.safeParse({ ...page, subscribers: ["a@b.co"] }).success).toBe(
      false,
    );
  });

  test("refuses an extra field on a component (a check target, say)", () => {
    const leaky = {
      ...page,
      components: [
        { id: "spc_1", name: "API", live: null, target: "https://internal.example/health" },
      ],
    };
    expect(publicStatusPageSchema.safeParse(leaky).success).toBe(false);
  });
});
