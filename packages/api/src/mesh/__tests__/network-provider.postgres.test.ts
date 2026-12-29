import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { seedOrganization, seedProject } from "../../__tests__/postgres-seed";
import {
  connectMesh,
  disconnectMesh,
  getMeshStatus,
  verifyMesh,
} from "../../routers/mesh/handlers";
import { getMeshNetwork } from "../../routers/mesh/queries";
import { configureProject, networkPolicy, projectOptions } from "../private-project";
import { fakeNetbird } from "./private-fixture";

afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const { state, fetchImpl } = fakeNetbird();
  vi.stubGlobal("fetch", fetchImpl);
  const organizationId = await seedOrganization("provider");
  const { projectId, slug } = await seedProject(organizationId);
  const ref = { organizationId, projectId };
  const credentials = {
    organizationId,
    provider: "netbird" as const,
    apiToken: "test-token",
    dnsLabel: "od",
    managementUrl: state.origin + "/api/",
  };
  return { state, ref, slug, credentials, organizationId };
}

describe("workspace provider and project network", () => {
  it("connects one account, stores no plaintext token and only enables the selected project", async () => {
    const { state, organizationId, ref, slug, credentials } = await setup();
    expect((await networkPolicy(ref)).network).toBeNull();
    expect((await connectMesh(credentials)).isOk()).toBe(true);
    const status = await getMeshStatus(organizationId);
    expect(status).toMatchObject({
      provider: "netbird",
      accountId: "account",
      selfHosted: true,
      managementUrl: state.origin,
    });
    const saved = await getMeshNetwork(organizationId);
    expect(saved?.apiTokenCiphertext).toBeTruthy();
    expect(JSON.stringify([saved, status])).not.toContain(credentials.apiToken);

    const options = await projectOptions(ref);
    expect(options.projectNetwork).toBe("otterdeploy-" + slug);
    expect(options.profile).toBeNull();
    expect(options.groups.map((g) => g.name)).not.toContain("All");
    const selection = {
      connection: options.connection,
      network: options.projectNetwork,
      clusterId: "pool",
      groupIds: ["admins"],
    };
    await expect(
      configureProject(ref, {
        ...selection,
        connection: { ...options.connection, accountId: "stale" },
      }),
    ).rejects.toThrow("provider changed");
    await expect(
      configureProject(ref, {
        ...selection,
        connection: { ...options.connection, managementUrl: "https://stale.example.test" },
      }),
    ).rejects.toThrow("provider changed");
    await configureProject(ref, selection);
    const policy = await networkPolicy(ref);
    expect(policy.network).toEqual({
      provider: "netbird",
      swarmNetwork: options.projectNetwork,
      proxyDomain: "private.example.test",
      groupIds: ["admins"],
    });
    expect(JSON.stringify([options, policy])).not.toContain(credentials.apiToken);
    const other = await seedProject(organizationId);
    expect(await networkPolicy({ organizationId, projectId: other.projectId })).toMatchObject({
      connected: true,
      network: null,
    });
    expect((await disconnectMesh(organizationId)).connected).toBe(false);
    expect((await getMeshNetwork(organizationId))?.apiTokenCiphertext).toBe("");
    expect((await networkPolicy(ref)).connected).toBe(false);
    expect((await connectMesh(credentials)).isOk()).toBe(true);
    expect(await networkPolicy(ref)).toEqual(policy);
    expect(state.writes).toEqual([]);
  });

  it("identifies the hosted account and refuses a different account during verification", async () => {
    const { state, organizationId, credentials, ref } = await setup();
    state.origin = "https://api.netbird.io";
    const hosted = { ...credentials, managementUrl: "" };
    state.offline = true;
    expect((await connectMesh(hosted)).isErr()).toBe(true);
    expect(await getMeshNetwork(organizationId)).toBeNull();
    state.offline = false;
    expect((await connectMesh(hosted)).isOk()).toBe(true);
    expect(await getMeshStatus(organizationId)).toMatchObject({
      managementUrl: state.origin,
      selfHosted: false,
    });
    expect((await verifyMesh(organizationId)).isOk()).toBe(true);
    const options = await projectOptions(ref);
    await configureProject(ref, {
      connection: options.connection,
      network: options.projectNetwork,
      clusterId: "pool",
      groupIds: ["admins"],
    });
    state.account = "different";
    expect((await verifyMesh(organizationId)).isErr()).toBe(true);
    expect(await getMeshStatus(organizationId)).toMatchObject({
      accountId: "account",
      status: "error",
      connected: false,
    });
    expect((await networkPolicy(ref)).connected).toBe(false);
    expect((await connectMesh(hosted)).isErr()).toBe(true);
    expect((await getMeshStatus(organizationId)).accountId).toBe("account");
    await disconnectMesh(organizationId);
    expect((await connectMesh(hosted)).isOk()).toBe(true);
    expect(await projectOptions(ref)).toMatchObject({ profileMismatch: true, profile: null });
    expect((await networkPolicy(ref)).connected).toBe(false);
  });
});
