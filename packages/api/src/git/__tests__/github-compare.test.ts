/** GitHub's comparison of two commits, read for a reported push. */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const ghFetch = vi.hoisted(() => vi.fn());
vi.mock("../github-app", () => ({
  apiBaseUrlForHost: () => "https://api.github.com",
  getInstallationToken: async (id: string) => ({ token: `token-of-${id}` }),
  ghFetch,
}));

import { resetApiBudget } from "../github-api-budget";
import { compareCommits } from "../github-compare";

const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  ok: status < 400,
  status,
  headers: { get: (name: string) => headers[name] ?? null },
  text: async () => JSON.stringify(body),
  json: async () => body,
});

const compare = (installationId: string | null = "42") =>
  compareCommits({ installationId, owner: "acme", repo: "app", base: "aaa", head: "feat/x" });

beforeEach(() => {
  ghFetch.mockReset();
  resetApiBudget();
});

describe("compareCommits", () => {
  it("reads where the commits stand and what changed, renames under both names", async () => {
    ghFetch.mockResolvedValue(
      answer(200, {
        status: "ahead",
        files: [{ filename: "b.ts", previous_filename: "a.ts" }, { filename: "c.ts" }],
      }),
    );
    expect((await compare()).unwrap()).toEqual({
      status: "ahead",
      files: ["b.ts", "a.ts", "c.ts"],
    });
    expect(ghFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/app/compare/aaa...feat%2Fx",
      { headers: expect.objectContaining({ Authorization: "Bearer token-of-42" }) },
    );
  });

  it("does not trust a file list GitHub may have cut short", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `${i}` }));
    ghFetch.mockResolvedValue(answer(200, { status: "ahead", files }));
    expect((await compare()).unwrap()?.files).toBeNull();
  });

  it("tells an unknown commit from a GitHub that did not answer", async () => {
    ghFetch.mockResolvedValue(answer(404, {}));
    expect((await compare()).unwrap()).toBeNull();
    ghFetch.mockResolvedValue(answer(500, {}));
    expect((await compare()).isErr()).toBe(true);
    ghFetch.mockRejectedValue(new Error("no route"));
    expect((await compare()).isErr()).toBe(true);
  });

  it("stops asking once the anonymous budget is spent", async () => {
    ghFetch.mockResolvedValue(answer(403, {}, { "x-ratelimit-remaining": "0" }));
    expect((await compare(null)).isErr()).toBe(true);
    expect((await compare(null)).isErr()).toBe(true);
    expect(ghFetch).toHaveBeenCalledTimes(1);
  });
});
