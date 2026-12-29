import { privateRequest } from "../netbird-services";

export const cluster = {
  id: "pool",
  type: "account",
  address: "private.example.test",
  online: true,
  private: true,
  connected_proxies: 1,
};
export const endpoint = {
  id: "unique-binding",
  domain: "app-123.private.example.test",
  host: "od-tools-web",
  port: 80,
  clusterId: "pool",
  suffix: cluster.address,
  groupIds: ["admins"],
  remoteId: null,
};
export function remote(body = privateRequest(endpoint)) {
  return {
    ...body,
    id: "remote",
    proxy_cluster: cluster.address,
    meta: { status: "active" },
    targets: body.targets.map((t) => ({
      ...t,
      options: { ...t.options, request_timeout: "5m0s" },
    })),
  };
}

export function fakeNetbird() {
  const state: {
    service: ReturnType<typeof remote> | null;
    writes: string[];
    lost: boolean;
    offline: boolean;
    divert: boolean;
    online: boolean;
    account: string;
    origin: string;
  } = {
    account: "account",
    origin: "https://management.example.test",
    service: null,
    writes: [],
    lost: false,
    offline: false,
    divert: false,
    online: true,
  };
  const fetchImpl = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (
        url.origin !== state.origin ||
        init?.redirect !== "error" ||
        new Headers(init.headers).get("Authorization") !== "Token test-token"
      )
        throw new Error("Unexpected request");
      if (state.offline) return new Response("do not echo test-token", { status: 503 });
      const path = url.pathname;
      const method = init.method;
      if (path === "/api/accounts") return Response.json([{ id: state.account }]);
      if (path === "/api/peers") return Response.json([]);
      if (path === "/api/groups")
        return Response.json([
          { id: "admins", name: "Admins" },
          { id: "dev", name: "Developers" },
          { id: "everyone", name: "All" },
          { id: "nodes", name: "otterdeploy-nodes" },
        ]);
      if (path === "/api/reverse-proxies/clusters")
        return Response.json([{ ...cluster, online: state.online }]);
      if (path === "/api/reverse-proxies/services" && method === "GET")
        return Response.json(state.service ? [state.service] : []);
      if (path === "/api/reverse-proxies/services/remote" && method === "GET")
        return state.service ? Response.json(state.service) : new Response("", { status: 404 });
      if (path === "/api/reverse-proxies/services/remote" && method === "DELETE") {
        if (state.service?.enabled) throw new Error("must disable first");
        state.writes.push(method);
        state.service = null;
        return new Response("");
      }
      if (
        ((method === "POST" && path === "/api/reverse-proxies/services") ||
          (method === "PUT" && path === "/api/reverse-proxies/services/remote")) &&
        typeof init.body === "string"
      ) {
        state.writes.push(method);
        const body: ReturnType<typeof privateRequest> = JSON.parse(init.body);
        if (!body.private || !body.access_groups.length) throw new Error("unsafe service");
        state.service = remote(body);
        if (state.divert) state.service.access_groups = ["everyone"];
        if (state.lost) throw new Error("response lost");
        return Response.json(state.service);
      }
      throw new Error("Unexpected path");
    },
    { preconnect: () => {} },
  );
  return { state, fetchImpl };
}
