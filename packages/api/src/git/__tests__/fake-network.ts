/**
 * A network with one GitLab on it, for tests that want the real outbound
 * policy: names resolve to what the test says, and an allowed request is
 * answered by the test instead of a socket. Only the two ends are replaced, so
 * everything the policy decides in between is the product's own.
 */
import type * as EgressPolicy from "@otterdeploy/shared/egress-policy";

interface Answer {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}

interface SeenRequest {
  url: string;
  address: string;
  headers: Record<string, string>;
}

export const network = {
  /** hostname → address */
  dns: new Map<string, string>(),
  /** What GitLab answers to a path below `/api/v4`. */
  gitlab: (_path: string, _token: string | undefined): Answer => ({ status: 404, body: {} }),
  seen: new Array<SeenRequest>(),
  reset() {
    network.dns = new Map();
    network.gitlab = () => ({ status: 404, body: {} });
    network.seen = [];
  },
};

const resolveHost: EgressPolicy.ResolveHost = async (hostname) => {
  const address = network.dns.get(hostname);
  return address ? [{ address, family: address.includes(":") ? 6 : 4 }] : [];
};

const request: EgressPolicy.PinnedRequest = async (url, { address }, init) => {
  const headers = init.headers ?? {};
  network.seen.push({ url: url.toString(), address, headers });
  const path = `${url.pathname}${url.search}`.replace("/api/v4", "");
  const answer = network.gitlab(path, headers["PRIVATE-TOKEN"]);
  return {
    status: answer.status ?? 200,
    headers: answer.headers ?? {},
    body: Buffer.from(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body)),
  };
};

/** The body of `vi.mock("@otterdeploy/shared/egress-policy", …)`. */
export function onFakeNetwork(real: typeof EgressPolicy): typeof EgressPolicy {
  return {
    ...real,
    egressFetch: (url, init, options) =>
      real.egressFetch(url, init, { ...options, resolveHost, request }),
    resolveEgressAddresses: (url, policy) => real.resolveEgressAddresses(url, policy, resolveHost),
  };
}
