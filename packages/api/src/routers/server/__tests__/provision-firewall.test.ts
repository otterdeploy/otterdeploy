import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { parse as parseYaml } from "yaml";

import {
  firewallBouncerInstallScript,
  managerHostOf,
  UNSUPPORTED_DISTRO_EXIT,
} from "../provision-firewall";
import { fakeHost } from "./fake-host";

describe("managerHostOf", () => {
  test("strips the swarm port", () => {
    expect(managerHostOf("10.0.0.5:2377")).toBe("10.0.0.5");
    expect(managerHostOf("100.64.1.9")).toBe("100.64.1.9");
  });

  test("keeps bracketed IPv6 intact", () => {
    expect(managerHostOf("[fd00::1]:2377")).toBe("[fd00::1]");
  });
});

describe("firewallBouncerInstallScript", () => {
  const script = firewallBouncerInstallScript("http://10.0.0.5:8080/", "k".repeat(32), "sudo");

  test("installs the nftables bouncer from packagecloud (noble pinned on ubuntu)", () => {
    expect(script).toContain("crowdsec-firewall-bouncer-nftables");
    expect(script).toContain('PC_ENV="os=ubuntu dist=noble"');
    expect(script).toContain("packagecloud.io/install/repositories/crowdsec/crowdsec");
  });

  test("starts + verifies the service and probes LAPI reachability", () => {
    expect(script).toContain("systemctl is-active crowdsec-firewall-bouncer");
    expect(script).toContain("http://10.0.0.5:8080/health");
    expect(script).toContain("CROWDSEC_LAPI_BIND");
  });

  test("bails with the sentinel exit on non-apt distros", () => {
    expect(script).toContain(`exit ${UNSUPPORTED_DISTRO_EXIT}`);
  });

  test("respects the no-sudo (root) form", () => {
    const root = firewallBouncerInstallScript("http://m:8080/", "key0123456789abcdef", "");
    expect(root).toContain('S=""');
  });
});

describe("the bouncer script, run", () => {
  const URL = "http://10.0.0.5:8080/";
  const CONFIG = "bouncers/crowdsec-firewall-bouncer.yaml";

  /** What earlier versions wrote: no hooks, so `input` only. */
  const PREVIOUS = `mode: nftables
update_frequency: 10s
log_mode: file
log_dir: /var/log/
log_level: info
api_url: ${URL}
api_key: old-key
`;

  /** Provision a host whose bouncer is installed, with `existing` as its config. */
  function provision(existing?: string) {
    const host = fakeHost({ "apt-get": "", curl: "", "crowdsec-firewall-bouncer": "" });
    if (existing !== undefined) host.write(CONFIG, existing);
    const script = firewallBouncerInstallScript(URL, "new-key", "");
    const run = host.run(script.replaceAll("/etc/crowdsec", host.dir));
    expect(run.code, run.out).toBe(0);
    const backup = host.files("bouncers").find((f) => f.includes(".yaml.bak-"));
    return {
      out: run.out,
      calls: host.calls(),
      config: host.read(CONFIG),
      mode: host.mode(CONFIG),
      backup: backup ? host.read(`bouncers/${backup}`) : null,
    };
  }

  test("covers traffic forwarded to containers, on a new server and one added earlier", () => {
    for (const existing of [undefined, PREVIOUS]) {
      const { config, mode } = provision(existing);
      expect(parseYaml(config)).toMatchObject({
        mode: "nftables",
        api_url: URL,
        api_key: "new-key",
        nftables_hooks: ["input", "forward"],
      });
      expect(mode).toBe(0o600);
    }
  });

  test("stops the running service before starting it, so it picks up the new key", () => {
    expect(provision(PREVIOUS).calls.filter((c) => /^(systemctl|nft)/.test(c))).toEqual([
      "systemctl enable crowdsec-firewall-bouncer",
      "systemctl stop crowdsec-firewall-bouncer",
      "nft delete table ip crowdsec",
      "nft delete table ip6 crowdsec6",
      "systemctl start crowdsec-firewall-bouncer",
      "systemctl is-active crowdsec-firewall-bouncer",
    ]);
  });

  test("keeps an operator's other settings and a backup, and says what they leave open", () => {
    const own = `mode: nftables
api_key: theirs
api_url: http://127.0.0.1:9090/
# keep me
deny_log: true
nftables:
  ipv4:
    set-only: true
nftables_hooks:
  - input
`;
    const r = provision(own);
    expect(r.backup).toBe(own);
    expect(r.config).toBe(own.replace("theirs", "new-key").replace("http://127.0.0.1:9090/", URL));
    expect(r.out).toContain("now takes its block list from otterdeploy's CrowdSec");
    expect(r.out).toContain("skips traffic forwarded to containers");
    // set-only: the tables are the operator's.
    expect(r.calls.join("\n")).not.toContain("nft delete");
  });

  test("re-applying to our own bouncer warns about nothing", () => {
    expect(provision(PREVIOUS).out).not.toContain("warning:");
  });
});

test("the config functions are scripts/install.sh's, word for word", () => {
  const root = join(import.meta.dirname, "../../../../../..");
  const installer = readFileSync(join(root, "scripts/install.sh"), "utf8");
  const script = firewallBouncerInstallScript("http://m:8080/", "key", "sudo");
  for (const name of ["render_bouncer_config", "bouncer_covers_forward"]) {
    const body = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m").exec(installer)?.[0];
    expect(body, name).toBeDefined();
    expect(script).toContain(body);
  }
});
