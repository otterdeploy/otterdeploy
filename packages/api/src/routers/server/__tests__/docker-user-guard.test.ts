/**
 * The published-port guard on an added server: Docker recreates DOCKER-USER
 * empty after a reboot, so the rule has to come back with docker.service.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";

import { dockerUserGuardScript } from "../host-firewall";
import { fakeHost } from "./fake-host";

const UNIT = "otterdeploy-docker-guard.service";
const RULE =
  "nft insert rule ip filter DOCKER-USER ct status dnat meta l4proto tcp ct original proto-dst != { 80, 443 } ct state new counter drop comment otterdeploy-guard";

function apply(host: ReturnType<typeof fakeHost>) {
  const script = dockerUserGuardScript()
    .replaceAll("/etc/systemd/system", host.dir)
    .replaceAll("/etc/otterdeploy", host.dir);
  const run = host.run(script);
  expect(run.code, run.out).toBe(0);
  return run.out;
}

describe("dockerUserGuardScript", () => {
  test("applies one script now, and through a unit tied to docker.service", () => {
    const host = fakeHost({
      nft: 'case "$*" in "-a list chain"*) echo "drop comment \\"otterdeploy-guard\\" # handle 7" ;; esac',
    });
    apply(host);
    const unit = host.read(UNIT);
    expect(unit).toContain("After=docker.service\nPartOf=docker.service");
    expect(unit).toContain("WantedBy=docker.service");
    expect(unit).toContain(`ExecStart=/bin/sh ${host.dir}/docker-user-guard.sh`);
    expect(host.calls()).toContain(`systemctl enable --now ${UNIT}`);

    // What a boot runs: the old rule goes by handle, one new rule goes in.
    host.write("calls", "");
    expect(host.run(`sh "${host.dir}/docker-user-guard.sh"`).code).toBe(0);
    expect(host.calls().slice(-2)).toEqual([
      "nft delete rule ip filter DOCKER-USER handle 7",
      RULE,
    ]);
  });

  test("still enables the unit when Docker isn't up yet", () => {
    const host = fakeHost({ nft: "exit 1" });
    expect(apply(host)).toContain("guard skipped");
    expect(host.calls()).toContain(`systemctl enable --now ${UNIT}`);
    expect(host.calls()).not.toContain(RULE);
  });

  test("leaves the guard off where an operator disabled the unit", () => {
    const host = fakeHost({ systemctl: 'case "$1" in is-enabled) exit 1 ;; esac' });
    host.write(UNIT, "[Unit]\n");
    expect(apply(host)).toContain("guard left off");
    expect(host.calls()).not.toContain(RULE);
    expect(host.exists("docker-user-guard.sh")).toBe(false);
  });

  test("writes the same unit as scripts/install.sh, so a host never has two", () => {
    const root = join(import.meta.dirname, "../../../../../..");
    const installer = readFileSync(join(root, "scripts/install.sh"), "utf8");
    const unit = /^\[Unit\]\nDescription=otterdeploy guard[\s\S]*?WantedBy=docker\.service$/m;
    const ours = unit.exec(dockerUserGuardScript())?.[0];
    expect(installer).toContain(`DOCKER_USER_GUARD_UNIT=${UNIT}`);
    expect(installer).toContain("DOCKER_USER_GUARD_SCRIPT=/etc/otterdeploy/docker-user-guard.sh");
    expect(
      unit
        .exec(installer)?.[0]
        .replace("$DOCKER_USER_GUARD_SCRIPT", "/etc/otterdeploy/docker-user-guard.sh"),
    ).toBe(ours);
  });
});
