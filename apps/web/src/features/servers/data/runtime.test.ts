/**
 * The Servers page subtitle names the runtime in use, checked
 * against the REAL English bundle so a renamed key fails here rather than
 * rendering its own name.
 */
import { describe, expect, it } from "vite-plus/test";

import { english } from "@/shared/test/english";

import { deployRuntime, serversDescriptionKey } from "./runtime";

function subtitle(view: Parameters<typeof deployRuntime>[0], count: number): string {
  return english.t(serversDescriptionKey(deployRuntime(view)), { count });
}

describe("Servers subtitle", () => {
  it("on the plain-Docker runtime it says so, with no swarm or stack wording", () => {
    const text = subtitle({ runtime: "docker" }, 2);
    expect(text).toBe("2 servers · plain Docker: every service runs on the control plane");
    expect(text.toLowerCase()).not.toContain("swarm");
    expect(text).not.toContain("Stack");
  });

  it("on the Swarm runtime it keeps the swarm wording", () => {
    expect(subtitle({ runtime: "swarm" }, 1)).toContain("1 node in this swarm");
  });

  it("on otterd it names otterd, not Docker", () => {
    expect(subtitle({ runtime: "otterd" }, 2)).toBe("2 servers · services run on otterd");
  });

  it("before the runtime is known it only counts", () => {
    expect(subtitle(null, 2)).toBe("2 servers");
  });
});
