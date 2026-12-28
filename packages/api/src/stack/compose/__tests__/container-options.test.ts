/** The compose keys Docker takes one to one, in every spelling Compose has. */
import type { ContainerOptions } from "@otterdeploy/shared/container-options";

import { describe, expect, it } from "vite-plus/test";

import { readContainerOptions } from "../container-options";
import { parseCompose } from "../parse";

const parse = (...lines: string[]) =>
  parseCompose(
    ["services:", "  web:", "    image: x", ...lines.map((l) => `    ${l}`)].join("\n"),
  ).unwrap();

function read(lines: string[], vars?: Record<string, string>) {
  const { services } = parse(...lines);
  const fill = vars && ((text: string) => text.replace(/\$\{(\w+)\}/g, (_, k) => vars[k] ?? ""));
  return readContainerOptions(services[0]?.container ?? {}, fill);
}

describe("what is read", () => {
  it.each<[string, ContainerOptions]>([
    ["hostname: broker", { hostname: "broker" }],
    ["working_dir: /app", { workingDir: "/app" }],
    ["init: true", { init: true }],
    ["init: false", { init: false }],
    ["shm_size: 1gb", { shmSizeBytes: 1024 ** 3 }],
    ['shm_size: "256m"', { shmSizeBytes: 256 * 1024 ** 2 }],
    ["shm_size: 67108864", { shmSizeBytes: 67_108_864 }],
    ["tmpfs: /run", { tmpfs: [{ target: "/run" }] }],
    [
      'tmpfs: ["/run", "/tmp:size=64m,mode=1777,noexec"]',
      { tmpfs: [{ target: "/run" }, { target: "/tmp", sizeBytes: 64 * 1024 ** 2, mode: 0o1777 }] },
    ],
    [
      "volumes: [{ type: tmpfs, target: /cache, tmpfs: { size: 1024, mode: 755 } }]",
      { tmpfs: [{ target: "/cache", sizeBytes: 1024, mode: 0o755 }] },
    ],
    [
      "ulimits: { nofile: 65535, memlock: { soft: -1, hard: -1 } }",
      {
        ulimits: [
          { name: "nofile", soft: 65_535, hard: 65_535 },
          { name: "memlock", soft: -1, hard: -1 },
        ],
      },
    ],
    [
      'extra_hosts: ["db:10.0.0.1", "v6=[::1]", "host.docker.internal:host-gateway"]',
      {
        extraHosts: [
          { host: "db", address: "10.0.0.1" },
          { host: "v6", address: "::1" },
          { host: "host.docker.internal", address: "host-gateway" },
        ],
      },
    ],
    ["extra_hosts: { db: 10.0.0.1 }", { extraHosts: [{ host: "db", address: "10.0.0.1" }] }],
    ["cap_add: [cap_chown, NET_RAW]", { capAdd: ["CHOWN", "NET_RAW"] }],
    ["cap_drop: [ALL]", { capDrop: ["ALL"] }],
    ["sysctls: { net.core.somaxconn: 1024 }", { sysctls: { "net.core.somaxconn": "1024" } }],
    ["sysctls: [net.core.somaxconn=1024]", { sysctls: { "net.core.somaxconn": "1024" } }],
    ["restart: always", {}],
  ])("%s", (line, options) => {
    expect(read([line])).toEqual({ options, problems: [] });
    expect(parse(line).warnings).toEqual([]);
  });

  it("extends: a host given again replaces the one it came with", () => {
    const { services } = parseCompose(`
services:
  base: { image: x, extra_hosts: ["db:10.0.0.1", "cache:10.0.0.2"], cap_drop: [ALL] }
  web: { extends: base, extra_hosts: ["db:10.0.0.9"] }
`).unwrap();
    expect(readContainerOptions(services[1]?.container ?? {}).options).toEqual({
      extraHosts: [
        { host: "db", address: "10.0.0.9" },
        { host: "cache", address: "10.0.0.2" },
      ],
      capDrop: ["ALL"],
    });
  });
});

describe("what cannot be used is left out and named", () => {
  it.each([
    ["shm_size: lots", "`shm_size: lots` is not a size and is ignored"],
    ['tmpfs: "/run:uid=1000"', "the option `uid` of the tmpfs at /run is ignored"],
    ["ulimits: { nofile: many }", "`ulimits.nofile` is not a number and is ignored"],
    // It would let one stack push ahead of every other on the server.
    ["ulimits: { rtprio: 99 }", "`ulimits.rtprio` is not supported and ignored"],
    ['extra_hosts: ["db"]', "`extra_hosts: db` has no IP address and is ignored"],
    ["cap_drop: [FLY]", "`cap_drop: FLY` is not a capability and is ignored"],
    [
      "sysctls: { vm.overcommit_memory: 1 }",
      "`sysctls: vm.overcommit_memory` belongs to the server, not to a container, and is ignored",
    ],
    [
      "sysctls: { kernel.panic: 1 }",
      "`sysctls: kernel.panic` belongs to the server, not to a container, and is ignored",
    ],
  ])("%s", (line, problem) => {
    expect(parse(line).warnings).toEqual([`service "web": ${problem}`]);
  });

  it("a capability beyond Docker's own set is read, and needs a grant", () => {
    const { options, problems } = read(["cap_add: [NET_ADMIN]"]);
    expect(options.capAdd).toEqual(["NET_ADMIN"]);
    expect(problems).toEqual([
      "`cap_add: NET_ADMIN` is left out until an installation administrator allows it for this stack",
    ]);
  });
});

describe("variables", () => {
  const lines = ["hostname: ${NAME}", "shm_size: ${SHM}", "cap_add: ['${CAP}']"];

  it("are left open until they are known", () => {
    expect(read(lines)).toEqual({ options: {}, problems: [] });
    expect(parse(...lines).warnings).toEqual([]);
  });

  it("are filled in at deploy, and then checked", () => {
    expect(read(lines, { NAME: "broker", SHM: "1g", CAP: "KILL" })).toEqual({
      options: { hostname: "broker", shmSizeBytes: 1024 ** 3, capAdd: ["KILL"] },
      problems: [],
    });
    expect(read(lines, { SHM: "x" }).problems).toEqual([
      "`shm_size: x` is not a size and is ignored",
    ]);
  });
});
