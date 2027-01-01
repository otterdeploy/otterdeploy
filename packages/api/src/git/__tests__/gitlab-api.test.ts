/**
 * The one exception to "no private addresses", and what a refused token says.
 * The outbound policy is the real one; only DNS and the socket are stand-ins.
 */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";

vi.mock("@otterdeploy/shared/egress-policy", async (importOriginal) => {
  const { onFakeNetwork } = await import("./fake-network");
  return onFakeNetwork(await importOriginal());
});
vi.mock("../../lib/egress-denylist", () => ({
  controlPlaneEgressDenylist: async () => ({
    blockedHosts: ["deploy.example.com"],
    blockedAddresses: ["10.9.9.9"],
  }),
}));
vi.mock("../../lib/egress-options", () => ({ egressAllowlist: async () => [] }));

import { approvedGitAddress, type GitlabConnection, gitlabGet } from "../gitlab-api";
import { network } from "./fake-network";

const TOKEN = "glpat-very-secret-value";
const connection = (over: Partial<GitlabConnection> = {}): GitlabConnection => ({
  host: "git.example.com",
  token: TOKEN,
  allowPrivateAddress: false,
  ...over,
});
const get = (over?: Partial<GitlabConnection>) =>
  gitlabGet(connection(over), "/version", z.object({ version: z.string() }));
const refusalOf = async (over?: Partial<GitlabConnection>) => {
  const answer = await get(over);
  return answer.isErr() ? answer.error : expect.fail("was not refused");
};

beforeEach(() => {
  network.reset();
  network.gitlab = () => ({ body: { version: "18.0" } });
});

describe("a GitLab on a private address", () => {
  it.each(["192.168.4.2", "10.1.2.3", "172.20.0.5", "100.70.1.2", "fd12::5"])(
    "%s is refused until an administrator allows the host, and reached then",
    async (address) => {
      network.dns.set("git.example.com", address);
      expect(await refusalOf()).toMatchObject({ reason: "blocked" });
      expect((await approvedGitAddress(connection())).isErr()).toBe(true);
      expect(network.seen).toEqual([]);

      expect((await get({ allowPrivateAddress: true })).isOk()).toBe(true);
      expect(network.seen).toMatchObject([{ address }]);
      const allowed = connection({ allowPrivateAddress: true });
      expect((await approvedGitAddress(allowed)).unwrap()).toBe(address);
    },
  );

  it.each([
    ["loopback", "127.0.0.1"],
    ["IPv6 loopback", "::1"],
    ["link-local metadata", "169.254.169.254"],
    ["metadata in CGNAT space", "100.100.100.200"],
    ["metadata in ULA space", "fd00:ec2::254"],
    ["an IPv4-mapped address", "::ffff:10.1.2.3"],
    ["the control plane", "10.9.9.9"],
  ])("allowing the host never opens %s", async (_name, address) => {
    network.dns.set("git.example.com", address);
    expect(await refusalOf({ allowPrivateAddress: true })).toMatchObject({ reason: "blocked" });
    const allowed = connection({ allowPrivateAddress: true });
    expect((await approvedGitAddress(allowed)).isErr()).toBe(true);
    expect(network.seen).toEqual([]);
  });

  it("never follows a redirect to somewhere else, with the allowance or the token", async () => {
    network.dns.set("git.example.com", "192.168.4.2");
    network.dns.set("vault.example.com", "192.168.4.3");
    network.gitlab = () => ({
      status: 302,
      body: "",
      headers: { location: "https://vault.example.com/secret" },
    });
    expect(await refusalOf({ allowPrivateAddress: true })).toMatchObject({ reason: "unavailable" });
    expect(network.seen.map((r) => r.address)).toEqual(["192.168.4.2"]);
  });

  it("refuses the control plane's own name", async () => {
    network.dns.set("deploy.example.com", "93.184.216.34");
    const refused = await refusalOf({ host: "deploy.example.com", allowPrivateAddress: true });
    expect(refused.reason).toBe("blocked");
  });
});

describe("a refused token says what to do", () => {
  beforeEach(() => network.dns.set("git.example.com", "93.184.216.34"));

  it.each([
    [401, { message: "401 Unauthorized" }, /wrong, expired or revoked/],
    [401, { error: "invalid_token", error_description: "Token is expired." }, /has expired/],
    [401, { error: "invalid_token", error_description: "Token was revoked." }, /was revoked/],
    [403, { error: "insufficient_scope" }, /missing a scope.*read_api and read_repository/],
    [403, { message: "403 Forbidden" }, /Reporter or higher/],
  ])("%i %j", async (status, body, message) => {
    network.gitlab = () => ({ status, body });
    const refused = await refusalOf();
    expect(refused.reason).toBe("token");
    expect(refused.message).toMatch(message);
    expect(refused.message).not.toContain(TOKEN);
  });

  it("does not blame the token when GitLab is down, or is not a GitLab", async () => {
    network.gitlab = () => ({ status: 502, body: "<html>" });
    expect((await refusalOf()).reason).toBe("unavailable");
    network.gitlab = () => ({ body: "<html>welcome</html>" });
    expect(await refusalOf()).toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("not GitLab's"),
    });
  });
});
