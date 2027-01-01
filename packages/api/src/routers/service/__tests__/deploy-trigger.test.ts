/**
 * What deploys a git-built service follows its binding: only an
 * installation-bound repo has the provider's push webhook. A repo bound by
 * public URL has no installation and deploys on a Deploy click, which the
 * Source card used to misstate as "pushing to its branch deploys it".
 */
import { describe, expect, test } from "vite-plus/test";

import { deployTriggerFromRepo } from "../views";

describe("deployTriggerFromRepo", () => {
  test("an installation-bound repo deploys on push", () => {
    expect(deployTriggerFromRepo({ installationId: "gti_abc", providerRepoId: "R_1" })).toBe(
      "push",
    );
  });

  test("a public-URL repo has no webhook and deploys manually", () => {
    expect(deployTriggerFromRepo({ installationId: null, providerRepoId: "public:x" })).toBe(
      "manual",
    );
  });

  test("a GitLab repo has no webhook either, but a CI job can report its pushes", () => {
    const providerRepoId = "gitlab:org_1:git.example.com:7";
    expect(deployTriggerFromRepo({ installationId: "gti_abc", providerRepoId })).toBe("ci");
    expect(deployTriggerFromRepo({ installationId: null, providerRepoId })).toBe("manual");
  });
});
