/**
 * What a real fresh install tripped over, pinned by running the shipped shell:
 * scripts/install.sh with its functions loaded, and the edge's start command
 * out of docker-compose.prod.yml. Host commands (docker, nft, systemctl) are
 * recorders on PATH; nothing outside a temp directory is touched.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const ROOT = join(import.meta.dirname, "../../../../..");
const INSTALLER = join(ROOT, "scripts/install.sh");

/** A temp host: a bin/ of recording stubs, and the installer's paths inside it. */
function host(stubs: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "installer-"));
  mkdirSync(join(dir, "bin"));
  const all = { docker: "", nft: "", systemctl: "", curl: "", caddy: "", ...stubs };
  for (const [name, body] of Object.entries(all)) {
    const path = join(dir, "bin", name);
    writeFileSync(path, `#!/bin/sh\necho "${name} $*" >> "${dir}/calls"\n${body}\n`);
    chmodSync(path, 0o755);
  }
  const path = `PATH="${dir}/bin:$PATH"`;
  const exec = (command: string[]) => {
    const p = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: `${p.stdout.toString()}${p.stderr.toString()}` };
  };
  return {
    dir,
    read: (name: string) => readFileSync(join(dir, name), "utf8"),
    write: (name: string, text: string) => writeFileSync(join(dir, name), text),
    calls: () =>
      existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").split("\n") : [],
    sh: (script: string) => exec(["sh", "-c", `${path}\n${script}`]),
    /** `body` with the installer's functions loaded and its paths in this host. */
    installer: (body: string) =>
      exec([
        "bash",
        "-c",
        `${path}; OTTERDEPLOY_SOURCE_ONLY=1 source "${INSTALLER}"; SUDO=""; ENV_FILE="${dir}/.env"
         BOUNCER_CONFIG="${dir}/bouncer.yaml"; DOCKER_USER_GUARD_SCRIPT="${dir}/guard.sh"; SYSTEMD_UNIT_DIR="${dir}"
         ${body}`,
      ]),
  };
}

describe("the edge's first start (docker-compose.prod.yml)", () => {
  const command = z
    .object({ services: z.object({ caddy: z.object({ command: z.array(z.string()) }) }) })
    .parse(parseYaml(readFileSync(join(ROOT, "docker-compose.prod.yml"), "utf8"))).services
    .caddy.command;

  /** Run the start script with the container's paths under a temp root. */
  function start(existing?: string) {
    const h = host();
    mkdirSync(join(h.dir, "etc/caddy"), { recursive: true });
    if (existing !== undefined) h.write("etc/caddy/Caddyfile", existing);
    const script = (command[2] ?? "")
      .replaceAll("$$", "$")
      .replaceAll("/etc/caddy", `${h.dir}/etc/caddy`)
      .replaceAll(/(-p .*) \/run\/caddy-admin$/gm, `$1 ${h.dir}/run`)
      .replaceAll("rm -f /run/", `rm -f ${h.dir}/run/`)
      .replaceAll("/config/", `${h.dir}/config/`);
    expect(h.sh(script)).toEqual({ code: 0, out: "" });
    expect(h.calls()[0]).toContain("caddy run --config");
    return h.read("etc/caddy/Caddyfile");
  }

  const STUB = `{
  admin unix//run/caddy-admin/admin.sock|0600
}
:80 {
  respond "otterdeploy is starting…" 503
}
`;

  it("is an argument list, which Compose passes on without splitting or unescaping it", () => {
    // As one string, Compose dropped the backslash of every `\n` in the stub.
    expect(command.slice(0, 2)).toEqual(["sh", "-c"]);
  });

  it("writes a stub Caddy can parse", () => {
    expect(start()).toBe(STUB);
  });

  it("repairs the one-line stub an older install left behind", () => {
    const broken =
      '{n  admin unix//run/caddy-admin/admin.sock|0600n}n:80 {n  respond "otterdeploy is starting…" 503n}n';
    expect(start(broken)).toBe(STUB);
  });

  it("keeps the Caddyfile the server wrote", () => {
    const real = "app.example.com {\n  reverse_proxy app:80\n}\n";
    expect(start(real)).toBe(real);
  });
});

describe("address pools", () => {
  it("knows when two ranges overlap", () => {
    const pairs = [
      ["10.200.0.0/16", "10.0.0.0/8", "yes"],
      ["10.0.0.0/8", "10.200.0.0/16", "yes"],
      ["172.20.0.0/14", "172.23.255.0/24", "yes"],
      ["172.20.0.0/14", "172.24.0.0/13", "no"],
      ["172.20.0.0/14", "172.16.0.0/16", "no"],
      ["172.20.0.0/14", "10.200.0.0/16", "no"],
    ];
    const r = host().installer(
      pairs.map(([a, b]) => `cidrs_overlap ${a} ${b} && echo yes || echo no`).join("\n"),
    );
    expect(r.out.trim().split("\n")).toEqual(pairs.map((p) => p[2]));
  });

  /** The `swarm init` a host whose daemon reports `pools` gets. */
  function swarmInit(pools: string, state = "inactive") {
    const h = host({
      docker: `case "$*" in *LocalNodeState*) echo ${state} ;; *DefaultAddressPools*) echo "${pools}" ;; esac`,
    });
    const r = h.installer("ADVERTISE_ADDR=192.0.2.1; ensure_swarm");
    expect(r.code).toBe(0);
    return { out: r.out, init: h.calls().find((c) => c.startsWith("docker swarm init")) };
  }

  it("gives the swarm its own range, apart from the daemon's", () => {
    const pool = host().installer('printf %s "$DOCKER_ADDRESS_POOL_BASE"').out;
    expect(pool).toBe("172.20.0.0/14");
    expect(swarmInit(pool).init).toBe(
      "docker swarm init --advertise-addr 192.0.2.1 --default-addr-pool 10.200.0.0/16 --default-addr-pool-mask-length 24",
    );
  });

  it("steps aside when the host keeps an older 10.0.0.0/8 daemon pool", () => {
    expect(swarmInit("10.0.0.0/8 fd00::/64").init).toContain("--default-addr-pool 172.16.0.0/16 ");
  });

  it("says so when no range is free", () => {
    const r = swarmInit("10.0.0.0/8 172.16.0.0/12");
    expect(r.init).toBe("docker swarm init --advertise-addr 192.0.2.1");
    expect(r.out).toContain("may overlap");
  });

  it("leaves an active swarm alone", () => {
    expect(swarmInit("10.0.0.0/8", "active").init).toBeUndefined();
  });
});

describe("DEPLOY_RUNTIME on a re-run", () => {
  function rerun(before: string) {
    const h = host();
    if (before) h.write(".env", before);
    const r = h.installer(
      'RUNTIME=docker; detect_server_ip() { printf 192.0.2.1; }; write_env; env_value DEPLOY_RUNTIME > "$ENV_FILE.runtime"',
    );
    expect(r.code).toBe(0);
    return h.read(".env.runtime").trim();
  }

  it.each([
    ["DEPLOY_RUNTIME=swarm\n", "swarm"],
    ['DEPLOY_RUNTIME="swarm"\n', "swarm"],
    ["DEPLOY_RUNTIME=docker\n", "docker"],
    ["", "docker"],
  ])("with %j in .env, writes %s", (before, runtime) => {
    expect(rerun(before)).toBe(runtime);
  });
});

describe("native CrowdSec bouncer", () => {
  const KEY = "k".repeat(32);
  const URL = "http://127.0.0.1:8080/";
  const configure = (existing?: string, had = true) => {
    const h = host();
    if (existing !== undefined) h.write("bouncer.yaml", existing);
    const r = h.installer(`DATE=now; configure_native_bouncer ${URL} ${KEY} ${had}`);
    expect(r.code).toBe(0);
    return {
      ...h,
      out: r.out,
      config: h.read("bouncer.yaml"),
      backup: readdirSync(h.dir).includes("bouncer.yaml.bak-now")
        ? h.read("bouncer.yaml.bak-now")
        : null,
    };
  };
  const parsed = (text: string) =>
    z
      .looseObject({ mode: z.string(), api_key: z.string(), nftables_hooks: z.array(z.string()) })
      .parse(parseYaml(text));

  /** What install.sh wrote before: no hooks, so `input` only. */
  const PREVIOUS = `mode: nftables
update_frequency: 10s
log_mode: file
log_dir: /var/log/
log_level: info
api_url: ${URL}
api_key: old-key
`;

  it("filters forwarded container traffic as well as the host's own", () => {
    for (const config of [configure().config, configure(PREVIOUS).config]) {
      expect(parsed(config)).toMatchObject({
        mode: "nftables",
        api_key: KEY,
        nftables_hooks: ["input", "forward"],
      });
    }
  });

  it("stops the running service before starting it, so it picks up the new key", () => {
    const calls = configure(PREVIOUS)
      .calls()
      .filter((c) => /^(systemctl (stop|start)|nft)/.test(c));
    expect(calls).toEqual([
      "systemctl stop crowdsec-firewall-bouncer",
      "nft delete table ip crowdsec",
      "nft delete table ip6 crowdsec6",
      "systemctl start crowdsec-firewall-bouncer",
    ]);
  });

  it("keeps an operator's other settings, and a backup", () => {
    const own = `mode: nftables
api_key: theirs
api_url: http://192.0.2.7:8080/
# keep me
deny_log: true
nftables:
  ipv4:
    set-only: true
nftables_hooks:
  - input
`;
    const r = configure(own);
    expect(r.backup).toBe(own);
    expect(r.config).toBe(own.replace("theirs", KEY).replace("http://192.0.2.7:8080/", URL));
    // Its hook list is respected, but the gap is said out loud.
    expect(r.out).toContain("skips traffic forwarded to containers");
    // set-only: the tables are the operator's.
    expect(r.calls().join("\n")).not.toContain("nft delete");
  });

  it("writes nothing new, and no backup, when the config is already right", () => {
    const { config } = configure();
    const again = configure(config);
    expect(again.config).toBe(config);
    expect(again.backup).toBeNull();
    expect(statSync(join(again.dir, "bouncer.yaml")).mode & 0o777).toBe(0o600);
  });

  it("an update refreshes only a bouncer this installer set up", () => {
    const update = (configKey: string, systemctl = "") => {
      const h = host({ systemctl, "crowdsec-firewall-bouncer": "" });
      h.write(".env", `CROWDSEC_FIREWALL_BOUNCER_KEY=${KEY}\n`);
      h.write("bouncer.yaml", PREVIOUS.replace("old-key", configKey));
      expect(h.installer("FIREWALL=true; refresh_native_bouncer").code).toBe(0);
      return h.read("bouncer.yaml").includes("forward");
    };
    expect(update(KEY)).toBe(true);
    expect(update("someone-elses")).toBe(false);
    expect(update(KEY, 'case "$1" in is-enabled) exit 1 ;; esac')).toBe(false);
  });
});

describe("DOCKER-USER guard after a reboot", () => {
  const GUARDED =
    'case "$*" in *"-a list chain"*) echo "drop comment \\"otterdeploy-guard\\" # handle 7" ;; esac';

  it("installs one script, run now and by a unit tied to docker.service", () => {
    const h = host({ nft: GUARDED });
    expect(h.installer("CONTROL_PLANE_PORT=8080; install_docker_user_guard").code).toBe(0);
    const unit = h.read("otterdeploy-docker-guard.service");
    expect(unit).toContain("After=docker.service\nPartOf=docker.service");
    expect(unit).toContain("WantedBy=docker.service");
    expect(unit).toContain(`ExecStart=/bin/sh ${h.dir}/guard.sh`);
    expect(h.calls()).toContain("systemctl enable --now otterdeploy-docker-guard.service");

    // What a boot runs: the old rule goes by handle, one new rule goes in.
    h.write("calls", "");
    expect(h.sh(`sh "${h.dir}/guard.sh"`).code).toBe(0);
    expect(h.calls().slice(-3, -1)).toEqual([
      "nft delete rule ip filter DOCKER-USER handle 7",
      "nft insert rule ip filter DOCKER-USER ct status dnat meta l4proto tcp ct original proto-dst != { 80, 443, 8080 } ct state new counter drop comment otterdeploy-guard",
    ]);
  });

  /** Does `install.sh update` put the guard on a host in this state? */
  function refreshed(nft: string, unit?: "enabled" | "disabled") {
    const h = host({
      nft,
      systemctl: unit === "disabled" ? 'case "$1" in is-enabled) exit 1 ;; esac' : "",
    });
    if (unit) h.write("otterdeploy-docker-guard.service", "[Unit]\n");
    expect(h.installer("refresh_docker_user_guard").code).toBe(0);
    return existsSync(join(h.dir, "guard.sh"));
  }

  it("an update restores it where it was installed, and nowhere else", () => {
    const live =
      'case "$*" in *"list chain"*) echo otterdeploy-guard ;; *"list table"*) exit 1 ;; esac';
    const rebooted = 'case "$*" in *"list table inet otterdeploy"*) exit 0 ;; esac';
    const never = 'case "$*" in *"list table"*) exit 1 ;; esac';
    expect(refreshed(live)).toBe(true);
    expect(refreshed(rebooted)).toBe(true);
    expect(refreshed(never)).toBe(false);
    expect(refreshed(never, "enabled")).toBe(true);
    expect(refreshed(live, "disabled")).toBe(false);
  });

  it("the uninstaller removes the unit, the script and the rule", () => {
    const uninstall = readFileSync(join(ROOT, "scripts/uninstall.sh"), "utf8");
    expect(uninstall).toContain("systemctl disable --now otterdeploy-docker-guard.service");
    expect(uninstall).toContain("/etc/systemd/system/otterdeploy-docker-guard.service");
    expect(uninstall).toContain("/etc/otterdeploy/docker-user-guard.sh");
    expect(uninstall).toContain("nft delete rule ip filter DOCKER-USER handle");
  });
});
