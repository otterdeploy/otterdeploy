/** The outcome recorded on the server row, from what the host answers. */
import { describe, expect, test } from "vite-plus/test";

import { installHostFirewall } from "../provision-host-firewall";

/** A session whose install script exits `exitCode` and whose probe says this. */
function host(exitCode: number, table: "present" | "absent", bouncer: "active" | "inactive") {
  return {
    runScript: (script: string) =>
      Promise.resolve(
        script.includes("OTTER_FW_BOUNCER")
          ? { exitCode: 0, output: `OTTER_FW_TABLE=${table}\nOTTER_FW_BOUNCER=${bouncer}\n` }
          : { exitCode, output: "" },
      ),
  };
}

const apply = (session: ReturnType<typeof host>) =>
  installHostFirewall(session, { sshPort: 22, peerIpsV4: [], privilege: "root" }, () => undefined);

describe("installHostFirewall", () => {
  test("applied: reports the bouncer as probed", async () => {
    expect(await apply(host(0, "present", "active"))).toEqual({
      status: "applied",
      bouncerActive: true,
    });
    expect(await apply(host(0, "present", "inactive"))).toMatchObject({ bouncerActive: false });
  });

  test("a running bouncer is still reported where ufw or firewalld is in charge", async () => {
    expect(await apply(host(0, "absent", "active"))).toMatchObject({
      status: "unsupported",
      bouncerActive: true,
    });
    expect(await apply(host(0, "absent", "inactive"))).toMatchObject({
      status: "unsupported",
      bouncerActive: false,
    });
  });

  test.each([1, 92])("and where our own rules failed (exit %i)", async (exitCode) => {
    expect(await apply(host(exitCode, "absent", "active"))).toMatchObject({
      status: "failed",
      bouncerActive: true,
    });
  });
});
