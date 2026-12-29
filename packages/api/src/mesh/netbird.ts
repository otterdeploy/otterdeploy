/**
 * NetBird Management API client.
 *
 * Works identically against the hosted service (https://api.netbird.io) and a
 * self-hosted management server: the base URL is the ONLY difference, which
 * is why "BYO hosted" and "BYO self-hosted" are one provider rather than two.
 *
 * Two details that are easy to get wrong and expensive to debug:
 *   - the auth header is `Authorization: Token <PAT>`, NOT `Bearer`;
 *   - setup keys must set `allow_extra_dns_labels`, or the management server
 *     rejects the wildcard DNS label at peer registration and every private
 *     hostname silently fails to resolve.
 *
 * Design: docs/designs/vpn-mesh.md
 */

import { Result } from "better-result";
import * as z from "zod";

import type {
  AccessPolicySpec,
  MeshEnrolmentKey,
  MeshGroup,
  MeshIdentity,
  MeshPeer,
  MeshProviderClient,
  MintNodeKeyOptions,
} from "./types";

import { NetbirdHttp } from "./netbird-http";
import {
  clusterSchema,
  remoteService,
  serviceIdentity,
  type privateRequest,
} from "./netbird-services";
import {
  clampTtl,
  ignoreMissing,
  type NetbirdPeer,
  netbirdAccountSchema,
  netbirdGroupSchema,
  netbirdPeerSchema,
  netbirdPolicySchema,
  netbirdSetupKeySchema,
  resolvePeerDomain,
  toMeshGroup,
} from "./netbird-wire";
import { MeshProviderError } from "./types";

// The wire shapes and the pure translations off them live in ./netbird-wire;
// re-exported here because ../netbird has always been their import path.
export { clampTtl, resolvePeerDomain } from "./netbird-wire";

/** Hosted NetBird. A self-hosted management server supplies its own base. */
export const NETBIRD_HOSTED_URL = "https://api.netbird.io";

export { normalizeManagementUrl, type NetbirdClientOptions } from "./netbird-http";

export class NetbirdClient extends NetbirdHttp implements MeshProviderClient {
  readonly kind = "netbird" as const;

  async listPrivateClusters() {
    const clusters = await this.request("/reverse-proxies/clusters", z.array(clusterSchema));
    if (!clusters) throw this.fail("Missing proxy cluster list.");
    return clusters;
  }

  async listServices() {
    const services = await this.request("/reverse-proxies/services", z.array(serviceIdentity));
    if (!services) throw this.fail("Missing reverse proxy service list.");
    return services;
  }

  async getService(id: string) {
    const result = await Result.tryPromise({
      try: () => this.request("/reverse-proxies/services/" + encodeURIComponent(id), remoteService),
      catch: (error) => error,
    });
    if (result.isErr()) {
      if (result.error instanceof MeshProviderError && result.error.status === 404) return null;
      throw result.error;
    }
    if (!result.value || result.value.id !== id)
      throw this.fail("NetBird returned a different service.");
    return result.value;
  }

  async writeService(id: string | null, body: ReturnType<typeof privateRequest>) {
    const remote = await this.request(
      "/reverse-proxies/services" + (id ? "/" + encodeURIComponent(id) : ""),
      serviceIdentity,
      { method: id ? "PUT" : "POST", body },
    );
    if (
      !remote ||
      (id && remote.id !== id) ||
      body.name !== remote.name ||
      remote.domain !== body.domain
    )
      throw this.fail("NetBird service write could not be verified.");
    return remote.id;
  }

  async deleteService(id: string) {
    await this.requestVoid("/reverse-proxies/services/" + encodeURIComponent(id), {
      method: "DELETE",
    });
  }

  async account() {
    const accounts = await this.request("/accounts", z.array(netbirdAccountSchema));
    const account = accounts?.[0];
    if (!account) {
      throw this.fail(
        "The token authenticated but the NetBird API returned no account. Use a token from an account you administer.",
      );
    }

    return account;
  }

  async verify(): Promise<MeshIdentity> {
    const account = await this.account();
    const peers: NetbirdPeer[] =
      (await this.request("/peers", z.array(netbirdPeerSchema)).catch(() => undefined)) ?? [];
    const { domain, source } = resolvePeerDomain(account, peers);

    return {
      accountId: account.id,
      accountLabel: account.domain ?? null,
      peerDomain: domain,
      peerDomainSource: source,
      peerCount: peers.length,
    };
  }

  async listGroups(): Promise<MeshGroup[]> {
    const groups = await this.request("/groups", z.array(netbirdGroupSchema));
    return (groups ?? []).map(toMeshGroup);
  }

  async ensureGroup(name: string): Promise<MeshGroup> {
    const existing = (await this.listGroups()).find((g) => g.name === name);
    if (existing) return existing;
    const created = await this.request("/groups", netbirdGroupSchema, {
      method: "POST",
      body: { name },
    });
    if (!created) {
      throw this.fail(
        `The NetBird management server at ${this.base} returned an empty response when creating group "${name}".`,
      );
    }
    return toMeshGroup(created);
  }

  async mintNodeKey(options: MintNodeKeyOptions): Promise<MeshEnrolmentKey> {
    const created = await this.request("/setup-keys", netbirdSetupKeySchema, {
      method: "POST",
      body: {
        name: options.name,
        type: "one-off",
        expires_in: clampTtl(options.expiresInSeconds),
        auto_groups: options.groupIds,
        usage_limit: 1,
        ephemeral: options.ephemeral,
        // Without this the management server rejects `--extra-dns-labels` at
        // registration and private hostnames never resolve.
        allow_extra_dns_labels: options.allowExtraDnsLabels,
      },
    });
    if (!created) {
      throw this.fail(
        `The NetBird management server at ${this.base} returned an empty response when minting a setup key.`,
      );
    }
    return {
      id: created.id,
      key: created.key,
      expiresAt: created.expires ? new Date(created.expires) : null,
    };
  }

  async revokeKey(keyId: string): Promise<void> {
    await this.requestVoid(`/setup-keys/${encodeURIComponent(keyId)}`, {
      method: "DELETE",
    }).catch(ignoreMissing);
  }

  async listPeers(): Promise<MeshPeer[]> {
    const peers = await this.request("/peers", z.array(netbirdPeerSchema));
    return (peers ?? []).map((p) => ({
      id: p.id,
      name: p.name ?? p.hostname ?? p.id,
      hostname: p.hostname ?? null,
      ip: p.ip ?? null,
      dnsLabel: p.dns_label ?? null,
      connected: p.connected ?? false,
      lastSeen: p.last_seen ? new Date(p.last_seen) : null,
      groupIds: (p.groups ?? []).map((g) => g.id),
    }));
  }

  async removePeer(peerId: string): Promise<void> {
    await this.requestVoid(`/peers/${encodeURIComponent(peerId)}`, {
      method: "DELETE",
    }).catch(ignoreMissing);
  }

  async ensureAccessPolicy(spec: AccessPolicySpec): Promise<void> {
    // NetBird is zero-trust: nothing is reachable until a policy says so. We
    // therefore never widen access implicitly: an empty source set means the
    // operator hasn't chosen who may connect, and the correct outcome is no
    // policy at all rather than a permissive one.
    if (spec.sourceGroupIds.length === 0 || spec.destinationGroupIds.length === 0) return;

    const body = {
      name: spec.name,
      description: "Managed by otterdeploy: access to private services",
      enabled: true,
      rules: [
        {
          name: spec.name,
          description: "Managed by otterdeploy",
          enabled: true,
          action: "accept",
          bidirectional: false,
          protocol: "tcp",
          ports: spec.ports,
          sources: spec.sourceGroupIds,
          destinations: spec.destinationGroupIds,
        },
      ],
    };

    const policies = await this.request("/policies", z.array(netbirdPolicySchema));
    const existing = (policies ?? []).find((p) => p.name === spec.name);
    if (existing) {
      await this.requestVoid(`/policies/${encodeURIComponent(existing.id)}`, {
        method: "PUT",
        body,
      });
      return;
    }
    await this.requestVoid("/policies", { method: "POST", body });
  }
}
