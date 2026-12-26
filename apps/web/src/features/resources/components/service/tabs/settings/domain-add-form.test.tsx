/**
 * Adding a custom domain. The add writes the route before it answers, so a
 * re-check in that window used to read the operator's own host as "Already in
 * use".
 */
import type { ComponentProps } from "react";

import { describe, expect, it, vi } from "vite-plus/test";

import { renderEnglish } from "@/shared/test/english";

vi.mock("@/shared/server/orpc", () => ({ orpc: {}, queryClient: {} }));

const { Availability } = await import("./domain-add-form");

function render(props: ComponentProps<typeof Availability>): string {
  return renderEnglish(<Availability {...props} />);
}

const taken = { available: false, reason: "taken" } as const;

describe("Availability", () => {
  it("says the add is running, not that the host is taken, while it is in flight", () => {
    const html = render({ adding: true, checking: false, verdict: taken, onThisService: false });
    expect(html).toContain("Adding");
    expect(html).not.toContain("Already in use");
  });

  it("names a host this service already answers on as its own", () => {
    const html = render({ adding: false, checking: false, verdict: taken, onThisService: true });
    expect(html).toContain("Already on this service");
    expect(html).not.toContain("Already in use");
  });

  it("still calls a host someone else holds taken", () => {
    const html = render({ adding: false, checking: false, verdict: taken, onThisService: false });
    expect(html).toContain("Already in use");
  });
});
