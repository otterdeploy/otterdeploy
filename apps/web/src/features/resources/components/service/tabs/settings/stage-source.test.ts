/** What the Source card writes into the manifest when it is saved. */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface Saved {
  manifest: { services: Record<string, unknown> };
}
const server = vi.hoisted(() => ({ service: {}, save: vi.fn<(saved: Saved) => void>() }));
vi.mock("@/shared/server/orpc", () => ({
  orpc: {
    project: {
      manifest: {
        get: {
          call: async () => ({ version: 3, manifest: { services: { api: server.service } } }),
        },
        save: { call: server.save },
      },
    },
  },
  queryClient: {},
}));
vi.mock("@/features/resources/data/resource", () => ({ RESOURCE_COLLECTION_KEY: [] }));

const { stageSource } = await import("./build-card-shared");

const stage = async (service: object, repo: string) => {
  server.service = service;
  await stageSource(
    { projectId: "prj_1", name: "api" },
    { repo, branch: "main", sourceSubdir: null, imageRepository: null, previews: false },
  );
  return server.save.mock.lastCall?.[0].manifest.services.api;
};

beforeEach(() => server.save.mockReset());

describe("stageSource", () => {
  const onGithub = { source: "git", repo: "acme/app", branch: "main" };
  const onGitlab = "git.example.com/acme/app";

  it("moves a service to another host and changes nothing else", async () => {
    expect(await stage(onGithub, onGitlab)).toEqual({ ...onGithub, repo: onGitlab });
    expect(await stage({ ...onGithub, repo: onGitlab }, "acme/app")).toEqual(onGithub);
  });

  it("still clears what the manifest had declared", async () => {
    const declared = { ...onGithub, imageRepository: "registry.example.com/acme/app" };
    expect(await stage(declared, onGitlab)).toEqual({
      ...onGithub,
      repo: onGitlab,
      imageRepository: null,
    });
  });

  it("writes every field for a change on one host, as before", async () => {
    expect(await stage(onGithub, "acme/other")).toEqual({
      ...onGithub,
      repo: "acme/other",
      sourceSubdir: null,
      imageRepository: null,
      previews: false,
    });
  });
});
