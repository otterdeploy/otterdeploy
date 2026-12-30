import { describe, expect, it, vi } from "vite-plus/test";

import { renderEnglish } from "@/shared/test/english";

vi.mock("@/shared/server/orpc", () => ({
  orpc: { mesh: { listGroups: { queryOptions: () => ({}) } } },
  queryClient: {},
}));
vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ orgSlug: "acme", projectSlug: "tools" }),
  Link: ({ children }: { children: string }) => <span>{children}</span>,
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: [{ id: "g1", name: "Operations" }] }),
}));
vi.mock("@/features/team/data/use-team", () => ({ useCanManageWorkspace: () => true }));
vi.mock("./networking-card", () => ({ ServiceNetworkingCard: () => null }));
vi.mock("./manifest-domains-card", () => ({ ManifestDomainsCard: () => null }));
vi.mock("@/features/projects/hooks/use-manifest-stage", () => ({
  useStageManifestChange: () => null,
}));
const { overlayRequest } = await import("./create-swarm-overlay");
const { NetBirdNetwork } = await import("@/features/mesh/netbird-network");
const { privatePrerequisite, stagedNetwork } = await import("./manifest-access-card");
const { NetBirdPaths, parsePaths } = await import("./netbird-paths");
const { portSelection } = await import("./netbird-port");
const { accessMessage, PrivateStatus } = await import("./private-access-card");

const access = {
  projectNetwork: "otterdeploy-tools",
  network: {
    provider: "netbird" as const,
    swarmNetwork: "otterdeploy-tools",
    groupIds: ["g1", "g2"],
    proxyDomain: "private.example.test",
  },
  attached: true,
  connected: true,
  hasPorts: true,
  ports: [{ port: 80, primary: true }],
  binding: {
    enabled: true,
    domain: "app-123.private.example.test",
    publicRoutes: [],
    port: 80,
    requestedPort: null,
    status: "active" as const,
    checkedAt: null,
    lastError: null,
  },
};
describe("private access settings", () => {
  it("keeps all paths private by default and shows the scope of saved exceptions", () => {
    const props = {
      domain: "crm.private.example.test",
      suffix: "private.example.test",
      disabled: false,
      onSave: vi.fn(),
    };
    const html = renderEnglish(<NetBirdPaths {...props} />);
    expect(html).toContain("Add public path");
    expect(html).not.toContain("Save public paths");
    const rules = parsePaths([
      { path: "/auth/callback", methods: ["GET"], ips: "192.0.2.1, 2001:db8::/32" },
    ]);
    expect(rules.data?.[0]?.allowedIps).toEqual(["192.0.2.1", "2001:db8::/32"]);
    const configured = renderEnglish(<NetBirdPaths {...props} publicRoutes={rules.data} />);
    for (const text of ["/auth/callback", "192.0.2.1", "2001:db8::/32", "Remove path 1", "404"])
      expect(configured).toContain(text);
    expect(configured).not.toContain("Save public paths");
    for (const ips of ["invalid", "192.0.2.1, invalid", ",,"]) {
      expect(parsePaths([{ path: "/auth/callback", methods: ["GET"], ips }]).success).toBe(false);
    }
    expect(parsePaths([{ path: "/auth/callback", methods: [], ips: "" }]).success).toBe(false);
    expect(parsePaths([]).data).toEqual([]);
  });
  it("defines an encrypted attachable overlay without modifying access groups", () => {
    expect(overlayRequest(" tools-netbird ")).toEqual({
      name: "tools-netbird",
      driver: "overlay",
      encrypted: true,
      attachable: true,
    });
  });
  it("only stages unambiguous internal HTTP targets without public access", () => {
    const web = { source: "image" as const, image: "nginx", ports: [{ container: 80 }] };
    expect(privatePrerequisite(web)).toBeNull();
    expect(stagedNetwork(web, access)).toEqual({
      provider: "netbird",
      swarmNetwork: "otterdeploy-tools",
    });
    expect(stagedNetwork(web, { ...access, connected: false })).toBeUndefined();
    expect(stagedNetwork(web, { ...access, projectNetwork: "another-network" })).toBeUndefined();
    expect(stagedNetwork(web, { ...access, network: null })).toBeUndefined();
    expect(privatePrerequisite({ ...web, domains: [{ domain: "app.example.test" }] })).toContain(
      "domains",
    );
    expect(privatePrerequisite({ source: "git", previews: true })).toContain("previews");
    expect(privatePrerequisite({ ...web, ports: [] })).toContain("HTTP");
    expect(privatePrerequisite({ ...web, ports: [{ container: 53, protocol: "udp" }] })).toContain(
      "UDP",
    );
    expect(
      privatePrerequisite({ ...web, ports: [{ container: 80, appProtocol: "tcp" }] }),
    ).toContain("TCP");
    const multi = { ...web, ports: [{ container: 80 }, { container: 8080 }] };
    expect(privatePrerequisite(multi)).toContain("primary");
    const network = {
      provider: "netbird" as const,
      swarmNetwork: "otterdeploy-tools",
      targetPort: 8080,
    };
    expect(privatePrerequisite({ ...multi, network })).toBeNull();
    expect(privatePrerequisite({ ...web, network })).toContain("declared");
  });
  it("shows the NetBird groups, proxy and Swarm attachment separately", () => {
    const html = renderEnglish(<NetBirdNetwork policy={access} attached />);
    for (const text of [
      "Operations, g2",
      "*.private.example.test",
      "otterdeploy-tools",
      "Configured",
      "Workspace provider",
      "Project network",
      "connected to NetBird",
    ])
      expect(html).toContain(text);
    expect(renderEnglish(<NetBirdNetwork policy={access} attached={false} />)).toContain(
      "Not attached",
    );
    const detached = { ...access, attached: false };
    expect(portSelection(detached, "80", true).valid).toBe(false);
    expect(renderEnglish(<PrivateStatus access={detached} />)).not.toContain("href=");
    expect(accessMessage(detached)).toContain("Swarm network missing");
  });
  it("only links to an active, confirmed private domain", () => {
    const active = renderEnglish(<PrivateStatus access={access} />);
    expect(active).toContain('href="https://app-123.private.example.test"');
    for (const status of ["pending", "error", "removing"] as const) {
      const disabled = {
        ...access,
        binding: { ...access.binding, status, enabled: status !== "removing" },
      };
      expect(renderEnglish(<PrivateStatus access={disabled} />)).not.toContain("href=");
      expect(accessMessage(disabled)).not.toContain("Active");
    }
    const disconnected = { ...access, connected: false };
    expect(renderEnglish(<PrivateStatus access={disconnected} />)).not.toContain("href=");
    expect(accessMessage(disconnected)).toContain("may still work");
  });
  it("requires a choice for ambiguous ports and administrator review for imports", () => {
    expect(portSelection(access, undefined, false).valid).toBe(true);
    const ambiguous = {
      ...access,
      ports: [
        { port: 80, primary: false },
        { port: 3000, primary: false },
      ],
    };
    expect(portSelection(ambiguous, undefined, false).valid).toBe(false);
    expect(portSelection(ambiguous, "3000", false).valid).toBe(true);
    const empty = { ...access, ports: [], hasPorts: false };
    expect(portSelection(empty, "8055", false).valid).toBe(false);
    expect(portSelection(empty, "8055", true).valid).toBe(true);
    expect(portSelection(empty, "65536", true).valid).toBe(false);
    expect(portSelection({ ...access, network: null }, undefined, true).valid).toBe(false);
  });
});
