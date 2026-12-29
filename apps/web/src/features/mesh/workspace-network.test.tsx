import { describe, expect, it, vi } from "vite-plus/test";

import { renderEnglish } from "@/shared/test/english";

const state = vi.hoisted(() => ({ connected: false, selfHosted: false }));
vi.mock("@/shared/server/orpc", () => ({
  orpc: {
    mesh: { status: { queryOptions: () => "status" } },
    project: { list: { queryOptions: () => "projects" } },
  },
  queryClient: {},
}));
vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ isPending: false }),
  useQuery: (key: string) => ({
    data:
      key === "projects"
        ? [{ id: "prj_one", slug: "tools", name: "Tools" }]
        : {
            provider: state.connected ? "netbird" : null,
            connected: state.connected,
            status: state.connected ? "connected" : null,
            selfHosted: state.selfHosted,
            managementUrl: state.selfHosted
              ? "https://management.example.test"
              : "https://api.netbird.io",
            accountId: state.connected ? "account-one" : null,
            strandedPrivateRoutes: 0,
            lastVerifiedAt: null,
          },
  }),
}));
const { WorkspaceNetwork } = await import("./workspace-network");
const { providerOrigin } = await import("./provider-form");

describe("workspace provider setup", () => {
  it("uses the hosted API or accepts a self-hosted HTTPS origin only", () => {
    expect(providerOrigin(false, "https://ignored.example.test")).toBe("https://api.netbird.io");
    expect(providerOrigin(true, "https://management.example.test:8443/api/")).toBe(
      "https://management.example.test:8443",
    );
    for (const url of [
      "",
      "http://host",
      "https://user:pass@host",
      "https://host/path",
      "https://host?q=1",
      "https://host/#x",
    ])
      expect(providerOrigin(true, url)).toBeNull();
  });
  it("shows a credential form only to an admin when setting up the provider", () => {
    state.connected = false;
    state.selfHosted = false;
    const admin = renderEnglish(<WorkspaceNetwork orgSlug="org" admin />);
    expect(admin).toContain("NetBird Cloud");
    expect(admin).toContain("Self-hosted");
    expect(admin).toContain('type="password"');
    expect(admin).not.toContain("Project network");
    const member = renderEnglish(<WorkspaceNetwork orgSlug="org" admin={false} />);
    expect(member).not.toContain("Personal access token");
    expect(member).toContain("workspace admin");
  });
  it("identifies the provider and takes admins to the right project without rendering a saved token", () => {
    state.connected = true;
    state.selfHosted = true;
    const admin = renderEnglish(<WorkspaceNetwork orgSlug="org" admin />);
    for (const text of [
      "management.example.test",
      "account-one",
      "Verify connection",
      "Replace token",
      "Project network",
      "Tools",
    ])
      expect(admin).toContain(text);
    expect(admin).not.toContain('type="password"');
    const member = renderEnglish(<WorkspaceNetwork orgSlug="org" admin={false} />);
    expect(member).toContain("account-one");
    expect(member).not.toContain("Replace token");
    expect(member).not.toContain("Verify connection");
  });
});
