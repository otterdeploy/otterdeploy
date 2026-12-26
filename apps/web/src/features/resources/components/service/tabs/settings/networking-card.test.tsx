/**
 * The card lists a host the moment it is submitted, rather than once the
 * server has answered.
 */
import { describe, expect, it, vi } from "vite-plus/test";

import { renderEnglish } from "@/shared/test/english";

vi.mock("@/shared/server/orpc", () => ({ orpc: {}, queryClient: {} }));
vi.mock("@/features/projects/data/proxy-routes", () => ({ proxyRoutesCollection: {} }));

const { PendingDomainRow } = await import("./networking-card");

describe("PendingDomainRow", () => {
  it("shows the host being added, marked busy", () => {
    const html = renderEnglish(<PendingDomainRow domain="app.example.com" />);
    expect(html).toContain("app.example.com");
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Adding");
  });
});
