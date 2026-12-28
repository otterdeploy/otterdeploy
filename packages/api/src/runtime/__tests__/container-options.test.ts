/** A container's options reach every backend, in that backend's words. */
import type { ContainerOptions } from "@otterdeploy/shared/container-options";

import { describe, expect, it } from "vite-plus/test";

import type { ContainerSpec } from "../types";

import { serviceToSpec } from "../../otterd/translate";
import { buildServiceSpec } from "../../swarm/internals";
import { buildContainerOptions } from "../docker-driver-helpers";

const data = { Type: "volume", Source: "d", Target: "/data", ReadOnly: false } as const;

const spec = (options?: ContainerOptions): ContainerSpec => ({
  resourceId: "res_1",
  resourceName: "web",
  projectSlug: "shop",
  serviceName: "shop-web",
  internalHostname: "web",
  image: "app:1",
  options,
  env: {},
  replicas: 1,
  restart: { condition: "any", delayMs: 5000 },
  ports: [],
  mounts: [data],
  forceUpdateCounter: 0,
});

const swarm = (options?: ContainerOptions) =>
  buildServiceSpec(spec(options), "net").TaskTemplate.ContainerSpec;
const docker = (options?: ContainerOptions) => buildContainerOptions(spec(options), "net");
const otterd = (options?: ContainerOptions) => serviceToSpec(spec(options), { nodeId: null });

const SHARED: ContainerOptions = {
  hostname: "broker",
  workingDir: "/app",
  init: true,
  shmSizeBytes: 1024,
  tmpfs: [{ target: "/run", sizeBytes: 2048 }],
  capAdd: ["NET_ADMIN"],
  capDrop: ["ALL"],
  sysctls: { "net.core.somaxconn": "1024" },
};
const ALL: ContainerOptions = {
  ...SHARED,
  ulimits: [{ name: "nofile", soft: 1, hard: 2 }],
  extraHosts: [{ host: "db", address: "10.0.0.1" }],
};
const run = { Type: "tmpfs", Target: "/run", TmpfsOptions: { SizeBytes: 2048 } };

describe("container options", () => {
  it("on Swarm, where /dev/shm is a tmpfs", () => {
    expect(swarm(ALL)).toMatchObject({
      Hostname: "broker",
      Dir: "/app",
      Init: true,
      Ulimits: [{ Name: "nofile", Soft: 1, Hard: 2 }],
      Hosts: ["10.0.0.1 db"],
      CapabilityAdd: ["CAP_NET_ADMIN"],
      CapabilityDrop: ["CAP_ALL"],
      Sysctls: { "net.core.somaxconn": "1024" },
      Mounts: [data, run, { Type: "tmpfs", Target: "/dev/shm", TmpfsOptions: { SizeBytes: 1024 } }],
    });
  });

  it("on plain Docker", () => {
    expect(docker(ALL)).toMatchObject({
      Hostname: "broker",
      WorkingDir: "/app",
      HostConfig: {
        Init: true,
        ShmSize: 1024,
        Ulimits: [{ Name: "nofile", Soft: 1, Hard: 2 }],
        ExtraHosts: ["db:10.0.0.1"],
        CapAdd: ["NET_ADMIN"],
        CapDrop: ["ALL"],
        Sysctls: { "net.core.somaxconn": "1024" },
        Mounts: [data, run],
      },
    });
  });

  it("on otterd, which refuses what it has no field for", () => {
    const { container, mounts } = otterd(SHARED).unwrap().task;
    expect(container).toMatchObject({
      hostname: "broker",
      workdir: "/app",
      init: true,
      capAdd: ["NET_ADMIN"],
      capDrop: ["ALL"],
      sysctls: { "net.core.somaxconn": "1024" },
    });
    expect(mounts?.map((m) => [m.kind, m.target, m.tmpfsSizeBytes])).toEqual([
      ["volume", "/data", undefined],
      ["tmpfs", "/run", 2048],
      ["tmpfs", "/dev/shm", 1024],
    ]);
    const refused = otterd(ALL);
    expect(refused.isErr() && refused.error.detail).toBe(
      "not supported on this runtime yet: ulimits, extra_hosts",
    );
  });

  it("without any, each is sent what it was before", () => {
    expect(swarm()).toEqual({
      Image: "app:1",
      Env: [],
      Hostname: "shop-web",
      Labels: expect.anything(),
      Mounts: [data],
    });
    expect(docker()).toMatchObject({ Hostname: "web" });
    expect(docker()).not.toHaveProperty("WorkingDir");
    expect(Object.keys(docker().HostConfig ?? {})).toEqual(["RestartPolicy", "Mounts"]);
  });

  it("a file's own /dev/shm wins over shm_size", () => {
    const own = swarm({ shmSizeBytes: 1024, tmpfs: [{ target: "/dev/shm", sizeBytes: 9 }] });
    expect(own.Mounts).toEqual([
      data,
      { Type: "tmpfs", Target: "/dev/shm", TmpfsOptions: { SizeBytes: 9 } },
    ]);
  });
});
