import * as z from "zod";

export const clusterSchema = z.object({
  id: z.string().min(1),
  type: z.string(),
  address: z.string(),
  online: z.boolean(),
  private: z.boolean().optional(),
  connected_proxies: z.number().int(),
});
export const serviceIdentity = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  name: z.string(),
  domain: z.string(),
});
export const remoteService = serviceIdentity.extend({
  proxy_cluster: z.string(),
  mode: z.string(),
  private: z.boolean(),
  enabled: z.boolean(),
  pass_host_header: z.boolean(),
  rewrite_redirects: z.boolean().default(false),
  terminated: z.boolean().default(false),
  access_groups: z.array(z.string()),
  auth: z.record(z.string(), z.unknown()),
  meta: z.object({ status: z.string() }),
  targets: z.array(
    z.object({
      target_type: z.string(),
      target_id: z.string(),
      host: z.string(),
      port: z.number().int(),
      enabled: z.boolean(),
      protocol: z.string(),
      path: z.string(),
      access_action: z.string().default("inherit"),
      options: z.object({
        direct_upstream: z.boolean(),
        skip_tls_verify: z.boolean().default(false),
        request_timeout: z.string(),
        custom_headers: z.record(z.string(), z.string()).nullish(),
        proxy_protocol: z.boolean().optional(),
      }),
    }),
  ),
});
export type RemoteService = z.infer<typeof remoteService>;
export type Cluster = z.infer<typeof clusterSchema>;

export class PrivateAccessError extends Error {}

/** A known network or identity mismatch must suspend even a previously working route. */
export class UnsafeTargetError extends PrivateAccessError {}

export function usableCluster(c: Cluster) {
  return (
    c.type === "account" &&
    c.online &&
    c.private === true &&
    c.connected_proxies > 0 &&
    c.address.length <= 225 &&
    c.address.includes(".") &&
    c.address.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

export function approvedGroups(ids: string[], groups: { id: string; name: string }[]) {
  const allowed = new Set(
    groups.filter((g) => g.name.trim().toLowerCase() !== "all").map((g) => g.id),
  );
  if (!ids.length || ids.some((id) => !id || !allowed.has(id))) {
    throw new PrivateAccessError("Select existing NetBird groups other than All.");
  }
  return [...new Set(ids)].sort();
}

export interface PrivateEndpoint {
  id: string;
  domain: string;
  clusterId: string;
  suffix: string;
  groupIds: string[];
  host: string;
  port: number;
}

export function privateRequest(endpoint: PrivateEndpoint, enabled = true) {
  return {
    name: "OtterDeploy · " + endpoint.id,
    domain: endpoint.domain,
    mode: "http",
    enabled,
    private: true,
    access_groups: endpoint.groupIds,
    auth: {},
    pass_host_header: true,
    rewrite_redirects: false,
    targets: [
      {
        target_type: "cluster",
        target_id: endpoint.host,
        host: endpoint.host,
        port: endpoint.port,
        protocol: "http",
        path: "/",
        access_action: "inherit",
        enabled: true,
        options: { direct_upstream: true, skip_tls_verify: false, request_timeout: "5m" },
      },
    ],
  };
}

export function assertOwned(
  remote: RemoteService,
  endpoint: Pick<PrivateEndpoint, "id" | "domain" | "clusterId" | "suffix">,
) {
  if (
    remote.name !== "OtterDeploy · " + endpoint.id ||
    remote.domain !== endpoint.domain ||
    ![endpoint.clusterId, endpoint.suffix].includes(remote.proxy_cluster) ||
    !remote.private ||
    remote.mode !== "http" ||
    remote.terminated
  ) {
    throw new PrivateAccessError(
      "NetBird ownership, cluster or private mode changed. Review the service in NetBird.",
    );
  }
}

export function matchesService(remote: RemoteService, endpoint: PrivateEndpoint, enabled = true) {
  assertOwned(remote, endpoint);
  const target = remote.targets[0];
  return (
    remote.enabled === enabled &&
    remote.pass_host_header &&
    !remote.rewrite_redirects &&
    Object.values(remote.auth).every(
      (value) => value == null || (Array.isArray(value) && !value.length),
    ) &&
    JSON.stringify([...remote.access_groups].sort()) ===
      JSON.stringify([...endpoint.groupIds].sort()) &&
    remote.targets.length === 1 &&
    !!target &&
    matchesTarget(target, endpoint)
  );
}

function matchesTarget(target: RemoteService["targets"][number], endpoint: PrivateEndpoint) {
  return (
    target.target_type === "cluster" &&
    target.target_id === endpoint.host &&
    target.host === endpoint.host &&
    target.port === endpoint.port &&
    target.protocol === "http" &&
    target.path === "/" &&
    target.access_action === "inherit" &&
    target.enabled &&
    target.options.direct_upstream &&
    !target.options.skip_tls_verify &&
    !target.options.proxy_protocol &&
    !Object.keys(target.options.custom_headers ?? {}).length &&
    ["5m", "5m0s"].includes(target.options.request_timeout)
  );
}
