/**
 * The services of a new stack all ask for the project's network at the same
 * moment. One created it and the others failed ("network with name … already
 * exists"), and stayed failed until someone redeployed them. Two new projects
 * at once were worse off: both networks got the same subnet, which the swarm
 * accepts, and then nothing starts on one of them.
 */
import { rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import * as z from "zod";

import { ensureProjectNetwork } from "../client";
import { pickOverlaySubnet } from "../overlay-subnet";

const socketPath = vi.hoisted(() => {
  const path = `/tmp/otterdeploy-net-race-${process.pid}.sock`;
  /* oxlint-disable-next-line node/no-process-env -- test env boundary: the swarm driver reads DOCKER_HOST through Docker.fromEnv */
  process.env.DOCKER_HOST = `unix://${path}`;
  return path;
});

const createBody = z.object({
  Name: z.string(),
  IPAM: z.object({ Config: z.array(z.object({ Subnet: z.string() })) }),
});

/** Overlay name → subnet, as the swarm holds them. */
const networks = new Map<string, string>();
let creates = 0;
/** What a create that lost to another process answers. */
let otherProcessFirst: string | null = null;

const view = (name: string) => ({
  Name: name,
  Driver: "overlay",
  IPAM: { Config: [{ Subnet: networks.get(name) }] },
});
const failure = (status: number, message: string) => Response.json({ message }, { status });

let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  rmSync(socketPath, { force: true });
  server = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(/^\/v[0-9.]+/, "");
      if (path === "/networks") return Response.json([...networks.keys()].map((n) => view(n)));
      if (path === "/networks/create") {
        const body = createBody.parse(await request.json());
        // Long enough for every caller to have looked and found nothing.
        await sleep(20);
        creates += 1;
        const taken = networks.has(body.Name);
        networks.set(body.Name, networks.get(body.Name) ?? body.IPAM.Config[0]?.Subnet ?? "");
        if (otherProcessFirst) return failure(500, otherProcessFirst);
        if (taken) return failure(409, `network with name ${body.Name} already exists`);
        return Response.json({ Id: body.Name }, { status: 201 });
      }
      const name = /^\/networks\/([^/]+)$/.exec(path)?.[1];
      if (name && networks.has(name)) return Response.json(view(name));
      return failure(404, `no such object: ${path}`);
    },
  });
});
afterAll(() => {
  void server.stop(true);
  rmSync(socketPath, { force: true });
});
beforeEach(() => {
  networks.clear();
  creates = 0;
  otherProcessFirst = null;
});

test("services deployed at once share the network one of them created", async () => {
  const names = await Promise.all(Array.from({ length: 4 }, () => ensureProjectNetwork("shop")));
  expect(names).toEqual(Array.from({ length: 4 }, () => "otterdeploy-shop"));
  expect(creates).toBe(1);
});

test.each([
  "network with name otterdeploy-shop already exists",
  "rpc error: code = Unknown desc = name conflicts with an existing object",
])("another process was first: %s", async (message) => {
  otherProcessFirst = message;
  expect(await ensureProjectNetwork("shop")).toBe("otterdeploy-shop");
});

test("a create that failed and left no network is still an error", async () => {
  vi.spyOn(networks, "set").mockReturnValueOnce(networks);
  otherProcessFirst = "no space left on device";
  await expect(ensureProjectNetwork("shop")).rejects.toThrow("no space left on device");
  // And it does not hold up the next one.
  otherProcessFirst = null;
  expect(await ensureProjectNetwork("shop")).toBe("otterdeploy-shop");
});

test("projects created at once get a subnet each", async () => {
  const slugs = ["one", "two", "three", "four", "five"];
  await Promise.all(slugs.map((slug) => ensureProjectNetwork(slug)));
  expect(new Set(networks.values()).size).toBe(slugs.length);
});

test("two processes that see the same free subnets start in different places", () => {
  const pick = (startAt: string) => pickOverlaySubnet([], { startAt });
  expect(pick("otterdeploy-shop")).not.toBe(pick("otterdeploy-blog"));
  expect(pick("otterdeploy-shop")).toBe(pick("otterdeploy-shop"));
  // From wherever it starts, it still finds the only one that is free.
  const taken = Array.from({ length: 256 }, (_, i) => `172.16.${i}.0/24`).filter(
    (subnet) => subnet !== "172.16.3.0/24",
  );
  expect(pickOverlaySubnet(taken, { startAt: "otterdeploy-shop" })).toBe("172.16.3.0/24");
});
