import { Result } from "better-result";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@otterdeploy/env/server", () => ({
  env: { OTTERDEPLOY_REGISTRY: "ghcr.io/otterdeploy" },
}));

const { isOwnImageTag, reclaimOwnImages } = await import("../own-images");

const REGISTRY = "ghcr.io/otterdeploy";

describe("isOwnImageTag", () => {
  it("claims platform releases and builds of deployed services", () => {
    expect(isOwnImageTag("ghcr.io/otterdeploy/server:v0.24.0", REGISTRY)).toBe(true);
    expect(isOwnImageTag("ghcr.io/otterdeploy/caddy:v0.24.0", REGISTRY)).toBe(true);
    expect(isOwnImageTag("otterdeploy-local/od-shop-web:abc123", REGISTRY)).toBe(true);
  });

  it("leaves everything else, including other images in a mirrored registry", () => {
    expect(isOwnImageTag("trigger-runner:local", REGISTRY)).toBe(false);
    expect(isOwnImageTag("postgres:18-alpine", REGISTRY)).toBe(false);
    expect(isOwnImageTag("ghcr.io/acme/api:1", "ghcr.io/acme")).toBe(false);
    expect(isOwnImageTag("ghcr.io/acme/server-tools:1", "ghcr.io/acme")).toBe(false);
  });

  it("does not mistake a registry port for a tag", () => {
    expect(isOwnImageTag("localhost:5000/server:v1", "localhost:5000")).toBe(true);
    expect(isOwnImageTag("localhost:5000/server", "localhost:5000")).toBe(true);
  });
});

describe("reclaimOwnImages", () => {
  it("removes only its own unused images and reports what Docker says it freed", async () => {
    const removed: string[] = [];
    const usage = [1_000, 400];
    const prune = vi.fn(async () => Result.ok({ SpaceReclaimed: 0 }));

    const freed = await reclaimOwnImages({
      system: { df: async () => Result.ok({ LayersSize: usage.shift() ?? 0 }) },
      containers: { list: async () => Result.ok([{ ImageID: "current" }]) },
      images: {
        list: async () =>
          Result.ok([
            { Id: "old", RepoTags: ["ghcr.io/otterdeploy/server:v1"] },
            { Id: "current", RepoTags: ["ghcr.io/otterdeploy/server:v2"] },
            { Id: "stale-build", RepoTags: ["otterdeploy-local/web:1"] },
            // Built on the host for another tool to start on demand.
            { Id: "runner", RepoTags: ["trigger-runner:local"] },
            // One of ours that somebody tagged to keep.
            { Id: "kept", RepoTags: ["otterdeploy-local/web:2", "backup:keep"] },
          ]),
        prune,
        getImage: (tag) => ({
          remove: async () => {
            removed.push(tag);
            return Result.ok([]);
          },
        }),
      },
    });

    expect(removed).toEqual(["ghcr.io/otterdeploy/server:v1", "otterdeploy-local/web:1"]);
    expect(prune).toHaveBeenCalledWith({ filters: { dangling: ["true"] } });
    expect(freed).toBe(600);
  });
});
