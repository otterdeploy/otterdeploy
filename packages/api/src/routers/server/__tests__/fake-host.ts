/**
 * A throwaway "server" for running the provisioning shell for real: a temp
 * directory plus a bin/ of stubs that record how they were called. Nothing
 * outside the directory is touched, as long as the caller rewrites the
 * script's absolute paths into `dir`.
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
import { dirname, join } from "node:path";

/** `stubs`: command name → extra shell the stub runs after recording itself. */
export function fakeHost(stubs: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-host-"));
  const at = (name: string) => join(dir, name);
  const read = (name: string) => readFileSync(at(name), "utf8");
  const write = (name: string, text: string) => {
    mkdirSync(dirname(at(name)), { recursive: true });
    writeFileSync(at(name), text);
  };
  for (const [name, body] of Object.entries({ systemctl: "", nft: "", ...stubs })) {
    write(`bin/${name}`, `#!/bin/sh\necho "${name} $*" >> "${at("calls")}"\n${body}\n`);
    chmodSync(at(`bin/${name}`), 0o755);
  }
  return {
    dir,
    read,
    write,
    exists: (name: string) => existsSync(at(name)),
    files: (name: string) => readdirSync(at(name)),
    mode: (name: string) => statSync(at(name)).mode & 0o777,
    calls: () => (existsSync(at("calls")) ? read("calls").trim().split("\n") : []),
    run: (script: string) => {
      const p = Bun.spawnSync(["bash", "-c", `PATH="${dir}/bin:$PATH"\n${script}`], {
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: p.exitCode, out: `${p.stdout.toString()}${p.stderr.toString()}` };
    },
  };
}
