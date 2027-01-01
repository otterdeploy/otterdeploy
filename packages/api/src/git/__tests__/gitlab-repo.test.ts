/** Branch heads, ancestry and changed files, read from GitLab's API. */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@otterdeploy/shared/egress-policy", async (importOriginal) => {
  const { onFakeNetwork } = await import("./fake-network");
  return onFakeNetwork(await importOriginal());
});
vi.mock("../../lib/egress-denylist", () => ({
  controlPlaneEgressDenylist: async () => ({ blockedHosts: [], blockedAddresses: [] }),
}));
vi.mock("../../lib/egress-options", () => ({ egressAllowlist: async () => [] }));
vi.mock("../gitlab-connection", async () => {
  const { Result } = await import("better-result");
  return {
    loadGitlabConnection: async () =>
      Result.ok({ host: "git.example.com", token: "t", allowPrivateAddress: false }),
  };
});
const github = vi.hoisted(() => ({ head: vi.fn(), compare: vi.fn() }));
vi.mock("../github-app", () => ({ fetchBranchHead: github.head }));
vi.mock("../github-compare", () => ({ compareCommits: github.compare }));

import { changedFiles, isAncestor, resolveBranchHead } from "../repo-host";
import { network } from "./fake-network";

const sha = (letter: string) => letter.repeat(40);
const KEY = "gitlab:1";
const project = "/projects/acme%2Ftools%2Fapp/repository";
const commit = (id: string) => ({ id, message: `message of ${id[0]}`, author_name: "dev" });
const pair = (base: string, head: string) => ({
  installationId: KEY,
  owner: "acme/tools",
  repo: "app",
  base,
  head,
});

/** Answers by path; anything else is a 404. */
const answers = (routes: Record<string, unknown>) => {
  network.gitlab = (path) =>
    path in routes ? { body: routes[path] } : { status: 404, body: { message: "404 Not Found" } };
};

beforeEach(() => {
  network.reset();
  network.dns.set("git.example.com", "93.184.216.34");
  github.head.mockReset();
  github.compare.mockReset();
});

describe("resolveBranchHead", () => {
  it("reads the branch, slashes and nested groups included", async () => {
    answers({ [`${project}/branches/feat%2Fx`]: { commit: commit(sha("a")) } });
    expect(await resolveBranchHead(KEY, "acme/tools", "app", "feat/x")).toEqual({
      sha: sha("a"),
      message: "message of a",
      authorName: "dev",
      authorAvatar: null,
    });
    expect(github.head).not.toHaveBeenCalled();
  });

  it("falls back to a tag, and takes a commit id as one", async () => {
    answers({
      [`${project}/commits/v1`]: commit(sha("b")),
      [`${project}/commits/${sha("c")}`]: commit(sha("c")),
    });
    expect((await resolveBranchHead(KEY, "acme/tools", "app", "v1")).sha).toBe(sha("b"));
    expect((await resolveBranchHead(KEY, "acme/tools", "app", sha("c"))).sha).toBe(sha("c"));
  });

  it("names the branch that is missing", async () => {
    await expect(resolveBranchHead(KEY, "acme/tools", "app", "gone")).rejects.toThrow(
      "GitLab has no branch gone in acme/tools/app",
    );
  });
});

describe("isAncestor", () => {
  const base = `${project}/merge_base?refs[]=${sha("a")}&refs[]=${sha("b")}`;
  it.each([
    ["behind the head", sha("a"), true],
    ["ahead of it", sha("b"), false],
    ["on another branch", sha("c"), false],
  ])("a commit %s", async (_name, shared, expected) => {
    answers({ [base]: { id: shared } });
    expect((await isAncestor(pair(sha("a"), sha("b")))).unwrap()).toBe(expected);
  });

  it("tells an unknown commit from a GitLab that did not answer", async () => {
    answers({});
    expect((await isAncestor(pair(sha("a"), sha("b")))).unwrap()).toBeNull();
    network.gitlab = () => ({ status: 500, body: {} });
    expect((await isAncestor(pair(sha("a"), sha("b")))).isErr()).toBe(true);
  });
});

describe("changedFiles", () => {
  const url = `${project}/compare?from=${sha("a")}&to=${sha("b")}&straight=true`;
  const diff = (old_path: string, new_path = old_path) => ({ old_path, new_path });

  it("lists renames under both names", async () => {
    answers({ [url]: { diffs: [diff("a.ts", "b.ts"), diff("c.ts")] } });
    expect(await changedFiles(pair(sha("a"), sha("b")))).toEqual(["b.ts", "a.ts", "c.ts"]);
  });

  it("does not trust a list that may be cut short, or that never came", async () => {
    answers({ [url]: { compare_timeout: true, diffs: [diff("a.ts")] } });
    expect(await changedFiles(pair(sha("a"), sha("b")))).toBeNull();
    answers({ [url]: { diffs: Array.from({ length: 1000 }, (_, i) => diff(`${i}`)) } });
    expect(await changedFiles(pair(sha("a"), sha("b")))).toBeNull();
    answers({});
    expect(await changedFiles(pair(sha("a"), sha("b")))).toBeNull();
  });
});

it("asks GitHub, and only GitHub, for everything that is not GitLab's", async () => {
  github.head.mockResolvedValue({ sha: sha("d") });
  for (const installation of ["42", null]) {
    await resolveBranchHead(installation, "acme", "app", "main");
    expect(github.head).toHaveBeenLastCalledWith(installation, "acme", "app", "main");
  }
  expect(network.seen).toEqual([]);
});
