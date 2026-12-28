/**
 * A stack's `./php.ini:/usr/local/etc/php/php.ini:ro` was written to the
 * control plane's disk and bind mounted. On an added server the task was
 * refused: "bind source path does not exist".
 */
import { Docker } from "@otterdeploy/docker";
import { DATA_ROOT } from "@otterdeploy/shared/paths";
import { rmSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import * as z from "zod";

import type { SpecMount } from "../file-mounts";
import type { SwarmServiceSpec } from "../service";

import { buildServiceSpec } from "../internals";
import { dropUnusedFiles, placeFiles } from "../shipped-files";

const { socketPath } = vi.hoisted(() => {
  /* oxlint-disable node/no-process-env -- test env boundary: the driver reads DOCKER_HOST, and the data root is read once at import */
  const socket = `/tmp/otterdeploy-files-${process.pid}.sock`;
  process.env.DOCKER_HOST = `unix://${socket}`;
  process.env.OTTERDEPLOY_DATA_DIR = `/tmp/otterdeploy-files-${process.pid}`;
  /* oxlint-enable node/no-process-env */
  return { socketPath: socket };
});

const HERE = "nodehere00";
const ADDED = "nodeadded0";
const secretBody = z.object({
  Name: z.string(),
  Labels: z.record(z.string(), z.string()),
  Data: z.string(),
});

interface World {
  secrets: Map<string, z.infer<typeof secretBody>>;
  /** Availability by node id. */
  nodes: Record<string, string>;
  service: { Spec: object; PreviousSpec?: object };
}
const world: World = { secrets: new Map(), nodes: {}, service: { Spec: {} } };

let server: ReturnType<typeof Bun.serve>;
let docker: Docker;
beforeAll(() => {
  rmSync(socketPath, { force: true });
  server = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(/^\/v[0-9.]+/, "");
      if (path === "/info") return Response.json({ Swarm: { NodeID: HERE } });
      if (path === "/nodes") {
        return Response.json(
          Object.entries(world.nodes).map(([ID, Availability]) => ({ ID, Spec: { Availability } })),
        );
      }
      if (path === "/secrets") {
        return Response.json(
          [...world.secrets].map(([ID, { Name, Labels }]) => ({ ID, Spec: { Name, Labels } })),
        );
      }
      if (path === "/secrets/create") {
        const secret = secretBody.parse(await request.json());
        const ID = `id-${secret.Name}`;
        world.secrets.set(ID, secret);
        return Response.json({ ID }, { status: 201 });
      }
      const removed = /^\/secrets\/(.+)$/.exec(path)?.[1];
      if (removed && request.method === "DELETE") {
        world.secrets.delete(removed);
        return new Response(null, { status: 204 });
      }
      if (path === "/services/svc") return Response.json({ ID: "svc", ...world.service });
      return Response.json({ message: path }, { status: 404 });
    },
  });
  docker = Docker.fromEnv();
});
afterAll(async () => {
  docker.destroy();
  void server.stop(true);
  rmSync(socketPath, { force: true });
  await rm(DATA_ROOT, { recursive: true, force: true });
});

const stackDir = join(DATA_ROOT, "orgs/org_a/resources/res_a");
async function write(path: string, content: string, mode = 0o644): Promise<void> {
  const file = join(stackDir, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, { mode });
}
beforeEach(async () => {
  world.secrets.clear();
  world.nodes = { [HERE]: "active", [ADDED]: "active" };
  world.service = { Spec: {} };
  await rm(stackDir, { recursive: true, force: true });
  await write("php.ini", "memory_limit=1G");
});

const bind = (source: string, target: string, readOnly = true): SpecMount => ({
  Type: "bind",
  Source: source.startsWith("/") ? source : join(stackDir, source),
  Target: target,
  ReadOnly: readOnly,
});
const spec = (mounts: SpecMount[], placementNodeId: string | null): SwarmServiceSpec => ({
  resourceId: "res_a",
  resourceName: "web",
  projectSlug: "acme",
  serviceName: "acme-web",
  internalHostname: "web",
  image: "app:1",
  env: {},
  replicas: 1,
  restart: { condition: "any", delayMs: 1000 },
  ports: [],
  mounts,
  forceUpdateCounter: 1,
  placementNodeId,
});
const containerOf = async (of: SwarmServiceSpec) =>
  buildServiceSpec(await placeFiles(docker, of), "net").TaskTemplate.ContainerSpec;
const sent = () =>
  [...world.secrets.values()].map((s) => Buffer.from(s.Data, "base64").toString("utf8")).toSorted();

const ini = "/usr/local/etc/php/php.ini";

describe("on another server", () => {
  test("a file goes along, at its path and with its mode, and no bind mount is left", async () => {
    await write("run.sh", "exec app", 0o755);
    const volume: SpecMount = { Type: "volume", Source: "data", Target: "/data", ReadOnly: false };
    const socket = bind("/var/run/docker.sock", "/var/run/docker.sock");
    const container = await containerOf(
      spec([bind("php.ini", ini), bind("run.sh", "/run.sh"), volume, socket], ADDED),
    );
    expect(container.Mounts).toEqual([volume, socket]);
    expect(container.Secrets?.map((s) => s.File)).toEqual([
      { Name: ini, UID: "0", GID: "0", Mode: 0o444 },
      { Name: "/run.sh", UID: "0", GID: "0", Mode: 0o555 },
    ]);
    expect(container.Secrets?.every((s) => world.secrets.has(s.SecretID))).toBe(true);
    expect(sent()).toEqual(["exec app", "memory_limit=1G"]);
  });

  test("a folder goes with all its files, and hides what the image has there", async () => {
    await write("conf/a.conf", "a");
    await write("conf/sub/empty", "");
    await write("outside", "not yours");
    await symlink("a.conf", join(stackDir, "conf/link.conf"));
    await symlink("../outside", join(stackDir, "conf/escape.conf"));
    const container = await containerOf(spec([bind("conf", "/etc/conf.d")], ADDED));
    expect(container.Mounts).toEqual([{ Type: "tmpfs", Target: "/etc/conf.d" }]);
    expect(container.Secrets?.map((s) => s.File.Name).toSorted()).toEqual([
      "/etc/conf.d/a.conf",
      "/etc/conf.d/link.conf",
      "/etc/conf.d/sub/empty",
    ]);
    // The swarm refuses an empty secret.
    expect(sent()).toEqual(["\n", "a"]);
  });

  test("an edited file is a new secret, an unchanged one is not sent again", async () => {
    const of = spec([bind("php.ini", ini)], ADDED);
    const [before] = (await containerOf(of)).Secrets ?? [];
    expect((await containerOf(of)).Secrets).toEqual([before]);
    expect(world.secrets.size).toBe(1);
    await write("php.ini", "memory_limit=2G");
    const [after] = (await containerOf(of)).Secrets ?? [];
    expect(after?.SecretName).not.toBe(before?.SecretName);
  });

  test("says which mounts the app might have meant to write to", async () => {
    await write("conf/a.conf", "a");
    const mounts = [bind("php.ini", ini), bind("conf", "/etc/conf.d", false)];
    expect((await placeFiles(docker, spec(mounts, ADDED))).files?.notKept).toEqual(["/etc/conf.d"]);
  });

  test("a file that is too large, or not there, is named", async () => {
    await write("big.bin", "x".repeat(600 * 1024));
    await expect(placeFiles(docker, spec([bind("big.bin", "/big.bin")], ADDED))).rejects.toThrow(
      "/big.bin is 600 kB, over 500 kB",
    );
    await expect(placeFiles(docker, spec([bind("nope", "/nope")], ADDED))).rejects.toThrow(
      "no file or folder for /nope",
    );
  });
});

describe("beside its files", () => {
  test("a service placed here keeps its bind mounts", async () => {
    const mounts = [bind("php.ini", ini, false)];
    expect(await placeFiles(docker, spec(mounts, HERE))).toEqual(spec(mounts, HERE));
    expect(world.secrets.size).toBe(0);
  });

  test("a service that may run anywhere runs here", async () => {
    const mounts = [bind("php.ini", ini)];
    expect(await placeFiles(docker, spec(mounts, null))).toEqual(spec(mounts, HERE));
    // On a single node there is nothing to choose.
    world.nodes = { [HERE]: "active" };
    expect(await placeFiles(docker, spec(mounts, null))).toEqual(spec(mounts, null));
    // And a manager that takes no tasks cannot run it.
    world.nodes = { [HERE]: "drain", [ADDED]: "active" };
    expect((await placeFiles(docker, spec(mounts, null))).files?.secrets).toHaveLength(1);
  });

  test("a service without files of ours is left alone", async () => {
    const mounts = [bind("/var/run/docker.sock", "/var/run/docker.sock")];
    expect(await placeFiles(docker, spec(mounts, null))).toEqual(spec(mounts, null));
  });
});

test("only secrets that neither the running nor the previous version uses are removed", async () => {
  const of = spec([bind("php.ini", ini)], ADDED);
  const versions: object[] = [];
  for (const content of ["one", "two", "three"]) {
    await write("php.ini", content);
    versions.push({ TaskTemplate: { ContainerSpec: await containerOf(of) } });
  }
  world.service = { Spec: versions[2] ?? {}, PreviousSpec: versions[1] };
  await dropUnusedFiles(docker, "acme-web", "svc");
  expect(sent()).toEqual(["three", "two"]);
  await dropUnusedFiles(docker, "acme-web", null);
  expect(sent()).toEqual([]);
});
