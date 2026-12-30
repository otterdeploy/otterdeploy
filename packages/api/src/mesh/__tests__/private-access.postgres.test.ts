import { db } from "@otterdeploy/db";
import {
  deployment,
  environment,
  project,
  platformSettings,
  meshNetwork,
  netbirdBinding,
  proxyRoute,
  resource,
  servicePort,
  serviceResource,
} from "@otterdeploy/db/schema";
import { eq, sql } from "drizzle-orm";
import { createRequestLogger } from "evlog";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  seedEnvironment,
  seedOrganization,
  seedProject,
  uniq,
} from "../../__tests__/postgres-seed";
import { desiredEdgeRevision, renderProjectCaddyfile } from "../../caddy";
import { listNetbirdPublicRoutes } from "../../caddy/netbird-routes";
import { listEnabledProxyRoutes, listEnabledRoutePlacements } from "../../caddy/queries";
import { encryptForDomain } from "../../lib/crypto";
import * as dns from "../../lib/dns-verify";
import { createComposeRecord } from "../../routers/compose/queries";
import { applyManifest } from "../../routers/project/manifest-apply";
import { loadPrivateState } from "../../routers/project/manifest-network-state";
import { createServiceRecord } from "../../routers/service/queries/service";
import { manifestSchema } from "../../stack/manifest/schema";
import { projectNetworkName } from "../../swarm/network-name";
import { serviceAccess, setServiceAccess } from "../private-bindings";
import { privateStackSeed } from "../private-compose";
import { hostnameProof } from "../private-domain";
import { configureProject } from "../private-project";
import { reconcileNextPrivate } from "../private-worker";
import { fakeNetbird } from "./private-fixture";

const log = createRequestLogger({ method: "TEST", path: "/mesh" });
const withdrawal = { provider: "netbird", enabled: false } as const;
const ready = async () => {};
async function setup() {
  const { state, fetchImpl } = fakeNetbird();
  vi.stubGlobal("fetch", fetchImpl);
  const organizationId = await seedOrganization("mesh");
  const { projectId, slug, mainEnvironmentId } = await seedProject(organizationId);
  const network = projectNetworkName(slug);
  const ref = { projectId, organizationId };
  await db.insert(meshNetwork).values({
    organizationId,
    provider: "netbird",
    accountId: "account",
    managementUrl: "https://management.example.test",
    apiTokenCiphertext: await encryptForDomain("test-token", "mesh-creds"),
  });
  const profile = {
    network,
    clusterId: "pool",
    groupIds: ["admins"],
    connection: {
      provider: "netbird" as const,
      accountId: "account",
      managementUrl: "https://management.example.test",
    },
  };
  await configureProject(ref, profile);
  const input = {
    projectId,
    environmentId: mainEnvironmentId,
    name: "web",
    image: "nginx:alpine",
    internalHostname: "web",
    serviceName: "od-" + slug + "-web",
    networkName: network,
    stackId: null,
    composeService: null,
  };
  const { resource: svc } = await createServiceRecord({
    ...input,
    ports: [{ containerPort: 80, appProtocol: "http", isPrimary: true }],
  });
  const endpoint = { ...ref, resourceId: svc.id };
  const route = {
    projectId,
    resourceId: svc.id,
    domain: uniq() + ".example.test",
    upstreamHost: input.serviceName,
    upstreamPort: 80,
    type: "http" as const,
    protocol: "http" as const,
  };
  const binding = async () =>
    (await db.select().from(netbirdBinding).where(eq(netbirdBinding.projectId, projectId)))[0];
  const retry = async () => {
    await db
      .update(netbirdBinding)
      .set({ nextCheck: new Date(0) })
      .where(eq(netbirdBinding.projectId, projectId));
  };
  const selection = { provider: "netbird" as const, swarmNetwork: network };
  return { state, endpoint, ref, profile, input, route, slug, binding, retry, selection };
}

afterEach(() => vi.unstubAllGlobals());

describe("private service persistence and worker", () => {
  it("applies a manifest-only change without rolling or adding public routes, serializes workers and withdraws after deletion", async () => {
    const { state, ref, input, endpoint, slug, binding, retry, profile, selection } = await setup();
    const apply = (network?: typeof selection & { targetPort?: number }) =>
      applyManifest({
        ...ref,
        log,
        manifest: manifestSchema.parse({
          project: slug,
          services: { web: { source: "image", image: input.image, network } },
        }),
      });
    const requested = { ...selection, targetPort: 80 };
    const mismatch = await apply({ ...requested, swarmNetwork: "wrong" });
    expect(mismatch.skipped[0]?.reason).toContain("approved Swarm network");
    expect(await binding()).toBeUndefined();
    expect(await apply(requested)).toMatchObject({ skipped: [], rollouts: [] });
    expect(await binding()).toMatchObject({ network: selection.swarmNetwork, requestedPort: 80 });
    expect(await apply(requested)).toMatchObject({ appliedCount: 0, skipped: [], rollouts: [] });
    expect(await serviceAccess(endpoint)).toMatchObject({
      network: { ...selection, groupIds: ["admins"], proxyDomain: "private.example.test" },
      attached: true,
      connected: true,
    });
    const domain = (await binding())?.domain;
    expect(domain).toMatch(/^app-[a-f0-9]{20}\.private\.example\.test$/);
    expect((await apply()).skipped).toEqual([]);
    expect((await binding())?.enabled).toBe(true);
    await Promise.all([reconcileNextPrivate(ready), reconcileNextPrivate(ready)]);
    expect(state.writes).toEqual(["POST"]);
    expect(await reconcileNextPrivate(ready)).toBe(false);
    expect(await binding()).toMatchObject({
      remoteId: "remote",
      status: "active",
      port: 80,
      host: input.serviceName,
    });
    await db
      .insert(deployment)
      .values({ resourceId: endpoint.resourceId, status: "running", image: "nginx:next" });
    expect((await binding())?.status).toBe("pending");
    expect(await reconcileNextPrivate(ready)).toBe(true);
    expect(state.writes).toEqual(["POST"]);
    await configureProject(ref, { ...profile, groupIds: ["dev"] });
    await reconcileNextPrivate(ready);
    expect(state.service?.access_groups).toEqual(["dev"]);
    expect((await binding())?.domain).toBe(domain);
    expect(
      await db.select().from(proxyRoute).where(eq(proxyRoute.resourceId, endpoint.resourceId)),
    ).toEqual([]);
    await db.delete(resource).where(eq(resource.id, endpoint.resourceId));
    state.offline = true;
    await reconcileNextPrivate(ready);
    expect(await binding()).toMatchObject({ remoteId: "remote", enabled: false, status: "error" });
    expect((await binding())?.lastError).not.toContain("test-token");
    state.offline = false;
    await retry();
    await reconcileNextPrivate(ready);
    expect(await binding()).toBeUndefined();
    expect(state.writes).toEqual(["POST", "PUT", "PUT", "DELETE"]);
  });
  it("rejects foreign tenants, networks, public domains, host ports and All", async () => {
    const { endpoint, ref, profile, route, selection, binding } = await setup();
    await expect(
      setServiceAccess({ ...endpoint, organizationId: await seedOrganization("other") }, selection),
    ).rejects.toThrow("Project not found");
    await expect(configureProject(ref, { ...profile, network: "other" })).rejects.toThrow(
      "network",
    );
    await expect(configureProject(ref, { ...profile, groupIds: ["everyone"] })).rejects.toThrow(
      "All",
    );
    await expect(
      setServiceAccess(endpoint, { ...selection, swarmNetwork: "other" }),
    ).rejects.toThrow("approved Swarm network");
    expect(await binding()).toBeUndefined();
    await db.insert(proxyRoute).values(route);
    await expect(setServiceAccess(endpoint, selection)).rejects.toThrow("public domains");
    await db.delete(proxyRoute).where(eq(proxyRoute.resourceId, endpoint.resourceId));
    const setPreviews = (previewsEnabled: boolean) =>
      db
        .update(serviceResource)
        .set({ previewsEnabled })
        .where(eq(serviceResource.resourceId, endpoint.resourceId));
    await setPreviews(true);
    await expect(setServiceAccess(endpoint, selection)).rejects.toThrow("previews");
    await setPreviews(false);
    await setServiceAccess(endpoint, selection);
    await expect(setPreviews(true)).rejects.toThrow();
    await expect(db.insert(proxyRoute).values(route)).rejects.toThrow();
    await expect(db.insert(proxyRoute).values({ ...route, resourceId: null })).rejects.toThrow();
    await expect(
      db
        .update(serviceResource)
        .set({ publicEnabled: true })
        .where(eq(serviceResource.resourceId, endpoint.resourceId)),
    ).rejects.toThrow();
    await expect(
      db.insert(servicePort).values({
        serviceResourceId: endpoint.resourceId,
        appProtocol: "tcp",
        containerPort: 3001,
      }),
    ).rejects.toThrow();
    await setServiceAccess(endpoint, withdrawal);
    await expect(db.insert(proxyRoute).values(route)).rejects.toThrow();
    await reconcileNextPrivate(ready);
    await db.insert(proxyRoute).values(route);
  });
  it("requires attachment and suspends the route if the approved overlay is detached", async () => {
    const { ref, endpoint, state, profile, selection, retry, binding } = await setup();
    const swarmNetwork = "tools-overlay";
    const setNetworks = (extraNetworks: string[]) =>
      db
        .update(serviceResource)
        .set({ extraNetworks })
        .where(eq(serviceResource.resourceId, endpoint.resourceId));
    await setNetworks([swarmNetwork]);
    await configureProject(ref, { ...profile, network: swarmNetwork });
    await setNetworks([]);
    expect((await serviceAccess(endpoint)).attached).toBe(false);
    await expect(setServiceAccess(endpoint, { ...selection, swarmNetwork })).rejects.toThrow(
      swarmNetwork,
    );
    await setNetworks([swarmNetwork]);
    await setServiceAccess(endpoint, { ...selection, swarmNetwork });
    await reconcileNextPrivate(ready);
    expect(state.service?.enabled).toBe(true);
    await setNetworks([]);
    await retry();
    await reconcileNextPrivate(ready);
    expect(state.service?.enabled).toBe(false);
    expect((await binding())?.lastError).toContain(swarmNetwork);
    await setNetworks([swarmNetwork]);
    await retry();
    await reconcileNextPrivate(ready);
    expect(state.service?.enabled).toBe(true);
  });
  it("refuses a wrong network before creating a service or replacing a public image", async () => {
    const { ref, slug, selection, route, input, endpoint, binding } = await setup();
    await db.insert(proxyRoute).values(route);
    const next = { source: "image", image: "nginx:next", ports: [{ container: 80 }] };
    const result = await applyManifest({
      ...ref,
      log,
      manifest: manifestSchema.parse({
        project: slug,
        services: {
          web: { ...next, network: selection },
          second: { ...next, network: { ...selection, swarmNetwork: "other" } },
        },
      }),
    });
    expect(result).toMatchObject({ appliedCount: 0, rollouts: [] });
    expect(result.skipped.map((skip) => skip.reason).join(" ")).toContain("public domains");
    expect(result.skipped.map((skip) => skip.reason).join(" ")).toContain("approved Swarm network");
    const [existing] = await db
      .select()
      .from(serviceResource)
      .where(eq(serviceResource.resourceId, endpoint.resourceId));
    expect(existing?.image).toBe(input.image);
    expect(await binding()).toBeUndefined();
  });
  it("filters private routes out of both Caddy consumers", async () => {
    const { route } = await setup();
    await db.insert(proxyRoute).values({ ...route, exposureScope: "private" });
    for (const rows of [await listEnabledProxyRoutes(), await listEnabledRoutePlacements()])
      expect(rows.some((r) => r.domain === route.domain)).toBe(false);
    await db
      .update(proxyRoute)
      .set({ exposureScope: "both" })
      .where(eq(proxyRoute.domain, route.domain));
    expect((await listEnabledProxyRoutes()).some((r) => r.domain === route.domain)).toBe(true);
  });
  it("does not enable a stale profile after changing the workspace account", async () => {
    const { endpoint, binding, selection } = await setup();
    await db
      .update(meshNetwork)
      .set({ accountId: "replacement" })
      .where(eq(meshNetwork.organizationId, endpoint.organizationId));
    expect(await serviceAccess(endpoint)).toMatchObject({ connected: false });
    await expect(setServiceAccess(endpoint, selection)).rejects.toThrow("original NetBird account");
    expect(await binding()).toBeUndefined();
  });
  it("resolves an asynchronous Compose child, verifies an admin port import, and handles explicit disable", async () => {
    const { ref, slug, input, state, binding, retry, selection } = await setup();
    const stack = await createComposeRecord({
      projectId: ref.projectId,
      name: "tools",
      source: "git",
      composeContent: null,
      stackName: slug,
      services: [],
    });
    const apply = (network: typeof selection | typeof withdrawal) =>
      applyManifest({
        ...ref,
        log,
        manifest: manifestSchema.parse({
          project: slug,
          composes: { tools: { source: "git", services: { app: { network } } } },
        }),
      });
    expect((await apply(selection)).skipped).toEqual([]);
    await reconcileNextPrivate(ready);
    expect((await binding())?.lastError).toContain("Compose child");
    const app = await createServiceRecord({
      ...input,
      name: "tools-app",
      internalHostname: "tools-app",
      serviceName: input.serviceName + "-app",
      stackId: stack.resource.id,
      composeService: "app",
      ports: [],
    });
    const endpoint = { ...ref, resourceId: app.resource.id };
    await expect(setServiceAccess(endpoint, { ...selection, targetPort: 8055 })).rejects.toThrow(
      "administrator",
    );
    await setServiceAccess(endpoint, { ...selection, targetPort: 8055 }, true);
    await retry();
    await reconcileNextPrivate(ready);
    expect((await serviceAccess(endpoint)).binding).toMatchObject({ status: "active", port: 8055 });
    expect(state.service?.targets[0]?.host).toBe(input.serviceName + "-app");
    expect((await apply(withdrawal)).skipped).toEqual([]);
    await reconcileNextPrivate(ready);
    expect(await binding()).toBeUndefined();
  });
  it("does not publish an unavailable cluster, an unready service or a different environment", async () => {
    const { ref, input, endpoint, state, retry, binding, selection } = await setup();
    const staging = await seedEnvironment(ref.projectId, "staging");
    const staged = await createServiceRecord({
      ...input,
      environmentId: staging,
      ports: [{ containerPort: 80, appProtocol: "http", isPrimary: true }],
    });
    await expect(
      setServiceAccess({ ...ref, resourceId: staged.resource.id }, selection),
    ).rejects.toThrow("approved project network");
    await setServiceAccess(endpoint, selection);
    await reconcileNextPrivate(async () => {
      throw new Error("not ready");
    });
    expect((await binding())?.status).toBe("error");
    state.online = false;
    await retry();
    await reconcileNextPrivate(ready);
    expect((await binding())?.lastError).toContain("cluster");
    expect(state.writes).toEqual([]);
  });
  it("rejects unsafe inline ports before deployment and protects a Git child before it exists", async () => {
    const { ref, slug, input, binding, selection } = await setup();
    const services = { app: { network: { ...selection, targetPort: 80 } } };
    const bad = await applyManifest({
      ...ref,
      log,
      manifest: manifestSchema.parse({
        project: slug,
        composes: {
          unsafe: {
            source: "inline",
            content: 'services:\n  app:\n    image: nginx\n    ports: ["80", "53/udp"]',
            services,
          },
        },
      }),
    });
    expect(bad.skipped).toHaveLength(1);
    expect(JSON.stringify(bad.skipped)).toContain("UDP");
    const rows = await db
      .select({ name: resource.name })
      .from(resource)
      .where(eq(resource.projectId, ref.projectId));
    expect(rows.map((r) => r.name)).not.toContain("unsafe");
    const stack = await createComposeRecord({
      projectId: ref.projectId,
      name: "stack",
      source: "git",
      composeContent: null,
      stackName: slug,
      services: [],
      seedPrivate: privateStackSeed({ ...ref, spec: { source: "git", services } }),
    });
    expect(await binding()).toMatchObject({
      ownerId: stack.resource.id,
      child: "app",
      requestedPort: 80,
      resourceId: null,
    });
    await expect(
      createServiceRecord({
        ...input,
        name: "stack-app",
        serviceName: input.serviceName + "-stack-app",
        internalHostname: "stack-app",
        stackId: stack.resource.id,
        composeService: "app",
        ports: [{ containerPort: 53, protocol: "udp", appProtocol: "tcp" }],
      }),
    ).rejects.toThrow();
    await db.delete(resource).where(eq(resource.id, stack.resource.id));
    await reconcileNextPrivate(ready);
    expect(await binding()).toBeUndefined();
  });
});

describe("same-host NetBird and public paths", () => {
  const domain = "crm.private.example.test";
  const publicRoutes = [
    { path: "/auth/callback", methods: ["GET"] },
    { path: "/hooks/*", methods: ["POST"], allowedIps: ["192.0.2.0/24"] },
  ];

  it("requires DNS proof before claiming a name and closes the public side if verification fails", async () => {
    const { state, endpoint, ref, selection, binding, retry } = await setup();
    const expected = hostnameProof(ref.projectId, domain);
    const recordName = "_otterdeploy-verify." + domain;
    const requested = {
      ...selection,
      domain,
      publicRoutes: [{ path: "/auth/callback", methods: ["GET" as const] }],
    };
    const verify = vi.spyOn(dns, "verifyDomainTxt").mockResolvedValue({
      ok: false,
      recordName,
      expected,
      found: [],
      reason: "no-record",
    });
    try {
      await expect(setServiceAccess(endpoint, requested)).rejects.toThrow(expected);
      expect(verify).toHaveBeenCalledWith({ domain, expectedToken: expected });
      expect(await binding()).toBeUndefined();
      expect(state.writes).toEqual([]);
      verify.mockResolvedValue({ ok: true, recordName, expected, found: [expected], reason: "ok" });
      await setServiceAccess(endpoint, requested);
      await reconcileNextPrivate(ready);
      expect(await listNetbirdPublicRoutes(ref.projectId)).toHaveLength(1);
      await retry();
      state.offline = true;
      await reconcileNextPrivate(ready);
      expect(await listNetbirdPublicRoutes(ref.projectId)).toEqual([]);
      state.offline = false;
      await setServiceAccess(endpoint, withdrawal);
      await reconcileNextPrivate(ready);
    } finally {
      verify.mockRestore();
    }
  });

  it("only renders verified active targets, preserves the private root and withdraws without rolling", async () => {
    const { state, endpoint, ref, selection, slug, input, binding } = await setup();
    await db
      .update(project)
      .set({ customDomain: "private.example.test", customDomainVerifiedAt: sql`now()` })
      .where(eq(project.id, ref.projectId));
    const apply = (network: unknown) =>
      applyManifest({
        ...ref,
        log,
        manifest: manifestSchema.parse({
          project: slug,
          services: { web: { source: "image", image: input.image, network } },
        }),
      });
    const requested = { ...selection, domain, targetPort: 80, publicRoutes };
    const routes = () => listNetbirdPublicRoutes(ref.projectId);
    const before = await desiredEdgeRevision();
    expect(await apply(requested)).toMatchObject({ skipped: [], rollouts: [] });
    expect(await routes()).toEqual([]);
    await reconcileNextPrivate(ready);
    expect(state.service).toMatchObject({
      domain,
      private: true,
      access_groups: ["admins"],
      targets: [{ path: "/", host: input.serviceName }],
    });
    expect(await routes()).toMatchObject([
      { domain, publicRoutes, upstreamPort: 80, usesAcme: true },
    ]);
    expect((await serviceAccess(endpoint)).binding?.publicRoutes).toEqual(publicRoutes);
    expect((await loadPrivateState(ref.projectId)).service(endpoint.resourceId).network).toEqual(
      requested,
    );
    expect(await apply(requested)).toMatchObject({ appliedCount: 0, skipped: [], rollouts: [] });
    const publicRevision = await desiredEdgeRevision();
    expect(publicRevision).not.toEqual(before);
    const rendered = await renderProjectCaddyfile(ref.projectId);
    expect(rendered.caddyfile).toContain("respond 404");
    expect(rendered.caddyfile).toContain("client_ip 192.0.2.0/24");
    expect((await listEnabledProxyRoutes()).some((r) => r.domain === domain)).toBe(false);
    await db
      .update(environment)
      .set({ protected: true })
      .where(eq(environment.id, input.environmentId));
    expect(await routes()).toEqual([]);
    await db
      .update(environment)
      .set({ protected: false })
      .where(eq(environment.id, input.environmentId));
    expect(await apply({ ...selection, publicRoutes: [publicRoutes[0]] })).toMatchObject({
      skipped: [],
      rollouts: [],
    });
    expect(await routes()).toEqual([]);
    await reconcileNextPrivate(ready);
    expect(await routes()).toMatchObject([
      { domain, publicRoutes: [publicRoutes[0]], upstreamPort: 80 },
    ]);
    expect(await desiredEdgeRevision()).not.toEqual(publicRevision);
    expect(await apply(selection)).toMatchObject({ skipped: [], rollouts: [] });
    expect(await routes()).toEqual([]);
    await reconcileNextPrivate(ready);
    expect(await desiredEdgeRevision()).toEqual(before);
    expect(await binding()).toMatchObject({
      domain,
      status: "active",
      publicRoutes: [],
      requestedPort: 80,
    });
    expect(state.writes).toEqual(["POST"]);
    await apply(withdrawal);
    await reconcileNextPrivate(ready);
  });

  it("reserves the name in both directions and rejects other suffixes and protected environments", async () => {
    const { ref, endpoint, selection, route, input } = await setup();
    await db
      .update(project)
      .set({ customDomain: "private.example.test", customDomainVerifiedAt: sql`now()` })
      .where(eq(project.id, ref.projectId));
    const requested = {
      ...selection,
      domain,
      publicRoutes: [{ path: "/auth/callback", methods: ["GET" as const] }],
    };
    for (const other of [
      "crm.other.test",
      "extra.crm.private.example.test",
      "private.example.test",
    ]) {
      await expect(setServiceAccess(endpoint, { ...requested, domain: other })).rejects.toThrow(
        "directly under",
      );
    }
    const otherRoute = { ...route, resourceId: null, upstreamHost: "od-other", domain };
    await db.insert(proxyRoute).values(otherRoute);
    await expect(setServiceAccess(endpoint, requested)).rejects.toThrow("reserved");
    await db.delete(proxyRoute).where(eq(proxyRoute.domain, domain));
    await db
      .update(environment)
      .set({ protected: true })
      .where(eq(environment.id, input.environmentId));
    await expect(setServiceAccess(endpoint, requested)).rejects.toThrow("unprotected");
    await db
      .update(environment)
      .set({ protected: false })
      .where(eq(environment.id, input.environmentId));
    await setServiceAccess(endpoint, requested);
    await expect(db.insert(proxyRoute).values(otherRoute)).rejects.toThrow();
    await expect(
      db.insert(platformSettings).values({ id: uniq(), controlPlaneFqdn: domain }),
    ).rejects.toThrow();
    await expect(
      setServiceAccess(endpoint, { ...requested, domain: "new.private.example.test" }),
    ).rejects.toThrow("Withdraw");
    await reconcileNextPrivate(ready);
    await setServiceAccess(endpoint, withdrawal);
    expect(await listNetbirdPublicRoutes(ref.projectId)).toEqual([]);
    await reconcileNextPrivate(ready);
  });
});
