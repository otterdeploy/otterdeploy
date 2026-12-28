/**
 * A key the platform does not support says so. `user:` was dropped without a
 * word: a stack that needed root ran as the image's own user and died on its
 * volume, and neither the save nor the deploy log named the key.
 */
import { describe, expect, it } from "vite-plus/test";

import { withoutGrantNotices } from "../grants";
import { parseCompose } from "../parse";

const parse = (yaml: string) => parseCompose(yaml).unwrap();
/** One service `web`, with these lines in it. */
const web = (...lines: string[]) =>
  parse(["services:", "  web:", "    image: x", ...lines.map((l) => `    ${l}`)].join("\n"));

describe("user", () => {
  it.each([
    ["user: root", "root"],
    ['user: "0:0"', "0:0"],
    ["user: 1000", "1000"],
    ["user: ${UID}:${GID}", "${UID}:${GID}"],
    ["user:", null],
    ["restart: always", null],
  ])("%s", (line, user) => {
    const file = web(line);
    expect(file.services[0]?.user).toBe(user);
    expect(file.warnings).toEqual([]);
  });
});

describe("a service's keys", () => {
  it.each([
    "privileged: true",
    "devices: [/dev/dri]",
    "domainname: example.com",
    "read_only: true",
    "container_name: web",
    "network_mode: host",
    "dns: 1.1.1.1",
    "mem_limit: 512m",
    "secrets: [token]",
    "a_key_from_the_future: 1",
  ])("%s is named", (line) => {
    const key = line.slice(0, line.indexOf(":"));
    expect(web(line).warnings).toEqual([`service "web": not supported and ignored: \`${key}\``]);
  });

  it("nested ones by their path, all of a service in one line", () => {
    const file = web(
      "read_only: true",
      "build: { context: ., target: prod }",
      "deploy: { replicas: 2, placement: { constraints: [a] }, resources: { reservations: { cpus: 1 } } }",
      "healthcheck: { test: [CMD, a], start_interval: 1s }",
    );
    expect(file.warnings).toEqual([
      'service "web": not supported and ignored: `read_only`, `build.target`, `deploy.placement`, ' +
        "`deploy.resources.reservations`, `healthcheck.start_interval`",
    ]);
  });

  it("every key that is supported stays quiet, and so do defaults and `x-` keys", () => {
    const file = web(
      "build: { context: ., dockerfile: D, args: { A: b } }",
      "command: [a]",
      "entrypoint: [b]",
      "user: root",
      "environment: { A: b }",
      "env_file: .env",
      'ports: ["80"]',
      "expose: [80]",
      'volumes: ["data:/data"]',
      "healthcheck: { test: [CMD, a], interval: 1s, timeout: 1s, retries: 1, start_period: 1s }",
      "restart: unless-stopped",
      "stop_grace_period: 1m",
      "stop_signal: SIGINT",
      "labels: { a: b }",
      "networks: [default]",
      "depends_on: { db: { condition: service_started } }",
      "deploy: { mode: replicated, replicas: 2, resources: { limits: { cpus: '1', memory: 1g } }, restart_policy: { condition: any } }",
      "privileged: false",
      "tty: false",
      "extra_hosts: []",
      "x-note: hi",
      "hostname: broker",
      "working_dir: /app",
      "init: true",
      "shm_size: 1gb",
      "tmpfs: /run",
      "ulimits: { nofile: 65535 }",
      "cap_add: [NET_BIND_SERVICE]",
      "cap_drop: [ALL]",
      "sysctls: { net.core.somaxconn: 1024 }",
    );
    expect(file.warnings).toEqual([]);
  });

  it("the ones that would mislead say what happens instead", () => {
    const file = web(
      "restart: on-failure:5",
      "depends_on: { db: { condition: service_healthy }, cache: { condition: service_started } }",
      'volumes: ["/data"]',
    );
    expect(file.services[0]?.restart).toBe("on-failure");
    expect(file.warnings).toEqual([
      expect.stringContaining("the retry limit in `restart: on-failure:5` is ignored"),
      expect.stringContaining("does not wait for db."),
      expect.stringContaining(
        "the volume at /data has no name and is not mounted. Name it (`data:/data`)",
      ),
    ]);
  });

  it("a key that comes in through `extends` counts too", () => {
    const { warnings } = parse(`
services:
  base: { image: x, privileged: true }
  web: { extends: base }
`);
    expect(warnings).toEqual([
      'service "base": not supported and ignored: `privileged`',
      'service "web": not supported and ignored: `privileged`',
    ]);
  });
});

describe("outside the services", () => {
  it("top-level keys, volume and network options", () => {
    const { warnings } = parse(`
name: app
services: { web: { image: x } }
secrets: { token: { file: ./t } }
volumes:
  data:
  old: { external: true }
networks:
  default: { driver: bridge }
  front: { ipam: { config: [{ subnet: 10.9.0.0/24 }] } }
`);
    expect(warnings).toEqual([
      "top-level `secrets` are not supported yet",
      'volume "old": `external` ignored. The stack gets a volume of its own, which starts empty',
      'network "front": `ipam` ignored. All services of a project share one network',
    ]);
  });
});

it("a grant that was given is not asked for again, everything else stays", () => {
  const { warnings } = web(
    'volumes: ["/var/run/docker.sock:/var/run/docker.sock", "/etc:/host"]',
    "cap_add: [NET_ADMIN, SYS_ADMIN]",
    "privileged: true",
  );
  expect(warnings).toHaveLength(5);
  const some = withoutGrantNotices(warnings, { dockerSocket: true, capabilities: ["NET_ADMIN"] });
  expect(some).toEqual([
    expect.stringContaining("`privileged`"),
    expect.stringContaining("`cap_add: SYS_ADMIN` is left out until an installation administrator"),
    expect.stringContaining('host path "/etc" is not mounted'),
  ]);
  const none = withoutGrantNotices(warnings, { dockerSocket: false, capabilities: [] });
  expect(none).toEqual(warnings);
});
