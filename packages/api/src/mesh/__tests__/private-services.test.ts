import { describe, expect, it } from "vite-plus/test";

import { resolveEnvironment } from "../../stack/manifest/merge";
import { serviceSchema, composeSchema, manifestSchema } from "../../stack/manifest/schema";
import { NetbirdClient } from "../netbird";
import { approvedGroups, privateRequest, usableCluster } from "../netbird-services";
import { chooseHttpPort } from "../private-port";
import { checkSwarmService, checkSwarmTasks, swarmOverlayId } from "../private-runtime";
import { publishPrivate, suspendRevoked, withdrawPrivate } from "../private-sync";
import { cluster, endpoint, fakeNetbird, remote } from "./private-fixture";

function setup() {
  const { state, fetchImpl } = fakeNetbird();
  return {
    state,
    client: new NetbirdClient({
      managementUrl: "https://management.example.test/api",
      token: "test-token",
      fetchImpl,
    }),
  };
}
describe("persistent private services", () => {
  it("recovers a lost POST, detects a no-op, updates with a full body and verifies removal", async () => {
    const { state, client } = setup();
    const ids: string[] = [];
    const remember = async (id: string) => {
      ids.push(id);
    };
    state.lost = true;
    await expect(publishPrivate(client, endpoint, remember)).rejects.toThrow();
    state.lost = false;
    await publishPrivate(client, endpoint, remember);
    expect(ids).toEqual(["remote"]);
    const stored = { ...endpoint, remoteId: "remote" };
    await publishPrivate(client, stored, remember);
    expect(state.writes).toEqual(["POST"]);
    await publishPrivate(client, { ...stored, port: 8080, groupIds: ["dev"] }, remember);
    expect(state.service).toMatchObject({
      private: true,
      access_groups: ["dev"],
      targets: [
        {
          host: endpoint.host,
          port: 8080,
          access_action: "inherit",
          options: { direct_upstream: true },
        },
      ],
    });
    await withdrawPrivate(client, stored);
    await withdrawPrivate(client, stored);
    expect(state.writes).toEqual(["POST", "PUT", "PUT", "DELETE"]);
    expect(state.service).toBeNull();
  });
  it("never adopts or deletes an unrelated portal with the same domain", async () => {
    const { state, client } = setup();
    state.service = { ...remote(), name: "portal" };
    await expect(publishPrivate(client, endpoint, async () => {})).rejects.toThrow(
      /already in use/,
    );
    await withdrawPrivate(client, endpoint);
    expect(state.service?.name).toBe("portal");
    await expect(withdrawPrivate(client, { ...endpoint, remoteId: "remote" })).rejects.toThrow(
      /ownership/,
    );
    expect(state.writes).toEqual([]);
  });
  it("keeps the ID but refuses to report success for a changed ACL", async () => {
    const { state, client } = setup();
    state.divert = true;
    const ids: string[] = [];
    await expect(
      publishPrivate(client, endpoint, async (id) => {
        ids.push(id);
      }),
    ).rejects.toThrow(/did not confirm/);
    expect(ids).toEqual(["remote"]);
    expect(state.writes).toEqual(["POST", "PUT"]);
    expect(state.service?.enabled).toBe(false);
  });
  it("refuses a public service or a different cluster even at the saved ID", async () => {
    const { state, client } = setup();
    for (const override of [{ private: false }, { proxy_cluster: "wrong" }]) {
      state.service = { ...remote(), ...override };
      await expect(
        publishPrivate(client, { ...endpoint, remoteId: "remote" }, async () => {}),
      ).rejects.toThrow(/ownership/);
    }
    expect(state.writes).toEqual([]);
  });
  it("allows only online private clusters and specific account groups", () => {
    expect(usableCluster(cluster)).toBe(true);
    for (const changes of [
      { type: "shared" },
      { private: false },
      { address: "bad.example/path" },
      { connected_proxies: 0 },
      { online: false },
    ])
      expect(usableCluster({ ...cluster, ...changes })).toBe(false);
    for (const groups of [[], ["all"], ["unknown"]])
      expect(() => approvedGroups(groups, [{ id: "all", name: "All" }])).toThrow();
    expect(privateRequest(endpoint).targets).toMatchObject([
      { host: endpoint.host, target_type: "cluster", protocol: "http", port: 80 },
    ]);
  });
  it("requires a declared unambiguous HTTP port or a reviewed import", () => {
    const port = {
      containerPort: 80,
      appProtocol: "http",
      protocol: "tcp",
      isPrimary: false,
    } as const;
    expect(chooseHttpPort([port], null)).toBe(80);
    expect(chooseHttpPort([port, { ...port, containerPort: 8080, isPrimary: true }], null)).toBe(
      8080,
    );
    expect(() => chooseHttpPort([port, { ...port, containerPort: 8080 }], null)).toThrow();
    expect(() => chooseHttpPort([{ ...port, appProtocol: "tcp" }], 80, true)).toThrow();
    expect(() => chooseHttpPort([], 8080)).toThrow();
    expect(chooseHttpPort([], 8080, true)).toBe(8080);
  });
  it("resolves only one non-ingress Swarm overlay with the approved name", () => {
    const tools = { Name: "tools", Id: "overlay-id", Driver: "overlay" };
    expect(swarmOverlayId([tools], "tools")).toBe("overlay-id");
    for (const networks of [
      [],
      [tools, tools],
      [{ ...tools, Driver: "bridge" }],
      [{ ...tools, Ingress: true }],
      [{ ...tools, Name: "tools-other" }],
    ])
      expect(() => swarmOverlayId(networks, "tools")).toThrow("Swarm overlay");
  });
  it("verifies the approved network ID on each running replica", () => {
    const task = {
      ServiceID: "one",
      Status: { State: "running" },
      NetworksAttachments: [{ Network: { ID: "net-id" } }],
    };
    const other = { ...task, NetworksAttachments: [{ Network: { ID: "other" } }] };
    const stopped = { ...other, Status: { State: "shutdown" } };
    expect(() =>
      checkSwarmTasks([task, stopped, { ...other, ServiceID: "two" }], "one", "net-id"),
    ).not.toThrow();
    expect(() => checkSwarmTasks([stopped], "one", "net-id")).toThrow("running");
    expect(() => checkSwarmTasks([task, other], "one", "net-id")).toThrow("overlay");
    expect(() =>
      checkSwarmTasks([{ ...task, NetworksAttachments: undefined }], "one", "net-id"),
    ).toThrow("overlay");
  });
  it("checks Swarm ownership, network, update state and host publication", () => {
    const target = { host: "od-web", resourceId: "svc", network: "tools" };
    const service = {
      ID: "one",
      Spec: {
        Name: target.host,
        Labels: { "otterdeploy.resource.id": "svc", "otterdeploy.managed": "true" },
        TaskTemplate: { Networks: [{ Target: "net-id" }] },
      },
    };
    expect(checkSwarmService(service, target, "net-id")).toBe("one");
    expect(() => checkSwarmService(service, target, "other")).toThrow();
    expect(() =>
      checkSwarmService(service, { ...target, resourceId: "other" }, "net-id"),
    ).toThrow();
    expect(() =>
      checkSwarmService(
        { ...service, Endpoint: { Ports: [{ PublishedPort: 8080 }] } },
        target,
        "net-id",
      ),
    ).toThrow();
    expect(() =>
      checkSwarmService({ ...service, UpdateStatus: { State: "updating" } }, target, "net-id"),
    ).toThrow();
  });
  it("replaces an inherited NetBird selection when an environment withdraws", () => {
    const network = { provider: "netbird", enabled: false };
    const parsed = manifestSchema.parse({
      project: "tools",
      services: {
        web: {
          source: "image",
          image: "nginx",
          network: { provider: "netbird", swarmNetwork: "otterdeploy-tools", targetPort: 80 },
        },
      },
      environments: { staging: { services: { web: { network } } } },
    });
    const merged = resolveEnvironment(parsed, "staging");
    expect(merged.isOk() && merged.value.services.web?.network).toEqual(network);
  });
  it("rejects mixed exposure before applying service or Compose manifests", () => {
    const network = { provider: "netbird", swarmNetwork: "otterdeploy-tools" };
    const spec = { source: "image", image: "nginx", network };
    expect(serviceSchema.parse(spec).network).toEqual(network);
    const ports = [{ container: 80 }, { container: 8080 }];
    expect(
      serviceSchema.safeParse({ ...spec, ports, network: { ...network, targetPort: 8080 } })
        .success,
    ).toBe(true);
    expect(
      serviceSchema.safeParse({
        ...spec,
        ports: [{ container: 80, primary: true }, { container: 8080 }],
      }).success,
    ).toBe(true);
    for (const change of [
      { ports },
      { ports: [] },
      { ports, network: { ...network, targetPort: 3000 } },
      { source: "git", previews: true },
      { domains: [{ domain: "app.test" }] },
      { ports: [{ container: 80, appProtocol: "tcp" }] },
      { network: { ...network, targetPort: 65536 } },
      { network: { ...network, provider: "tailscale" } },
      { network: { ...network, provider: "lan" } },
      { network: { ...network, swarmNetwork: " " } },
      { network: { provider: "netbird" } },
      { network: { ...network, groupIds: ["all"] } },
      { network: { ...network, enabled: false } },
      { privatePort: 80 },
      { privateAccess: true },
      { privateAccess: false },
    ]) {
      expect(serviceSchema.safeParse({ ...spec, ...change }).success).toBe(false);
    }
    expect(
      composeSchema.safeParse({
        source: "inline",
        content: "services: {}",
        services: { web: { network } },
        exposed: [{ service: "web", port: 80 }],
      }).success,
    ).toBe(false);
  });
});

it("suspends a revoked audience during a failed rollout without granting new access", async () => {
  const { state, client } = setup();
  state.service = remote();
  const intent = { ...endpoint, remoteId: "remote" };
  await suspendRevoked(client, intent);
  expect(state.writes).toEqual([]);
  await suspendRevoked(client, { ...intent, groupIds: ["dev"] });
  expect(state.writes).toEqual(["PUT"]);
  expect(state.service).toMatchObject({ enabled: false, access_groups: ["admins"] });
});

it("also suspends a revoked audience after a lost create response", async () => {
  const { state, client } = setup();
  state.lost = true;
  await expect(publishPrivate(client, endpoint, async () => {})).rejects.toThrow();
  state.lost = false;
  await suspendRevoked(client, { ...endpoint, groupIds: ["dev"] });
  expect(state.writes).toEqual(["POST", "PUT"]);
  expect(state.service?.enabled).toBe(false);
});
