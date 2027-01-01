/**
 * The Source card's promise about what deploys a service follows the binding:
 * a public-URL repo has no push webhook.
 */
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@/shared/server/orpc", () => ({ orpc: {}, queryClient: {} }));

const { boundRepoId, defaultInstallation, repoOptions, sourceDescriptionKey } =
  await import("./source-card-model");

describe("sourceDescriptionKey", () => {
  it("promises push deploys only for an installation-bound repo", () => {
    expect(sourceDescriptionKey("push")).toBe("resources.source.description");
  });
  it("says a GitLab binding deploys when CI reports the push", () => {
    expect(sourceDescriptionKey("ci")).toBe("resources.source.descriptionCi");
  });
  it("says a public-URL binding deploys on a Deploy click", () => {
    expect(sourceDescriptionKey("manual")).toBe("resources.source.descriptionManual");
  });
  it("promises neither while the binding is unknown", () => {
    expect(sourceDescriptionKey(undefined)).toBe("resources.source.descriptionUnknown");
    expect(sourceDescriptionKey(null)).toBe("resources.source.descriptionUnknown");
  });
});

describe("moving a service between GitHub and GitLab", () => {
  const installations = [
    { id: "on-github", kind: "github" },
    { id: "on-gitlab", kind: "gitlab" },
  ];

  it("opens on the host the saved repository is on", () => {
    expect(defaultInstallation(installations, "acme/app")).toBe("on-github");
    expect(defaultInstallation(installations, "git.example.com/acme/app")).toBe("on-gitlab");
    expect(defaultInstallation(installations, "")).toBe("on-github");
    expect(defaultInstallation([{ id: "only", kind: "gitlab" }], "acme/app")).toBe("only");
    expect(defaultInstallation([], "acme/app")).toBeNull();
  });

  it("never takes a GitLab repository for the GitHub one of the same name", () => {
    const repos = [{ id: "gitr_lab", ref: "git.example.com/acme/app" }];
    expect(repoOptions(repos, "acme/app")).toEqual(["acme/app", "git.example.com/acme/app"]);
    expect(boundRepoId(repos, "acme/app")).toBeNull();
    expect(boundRepoId(repos, "git.example.com/acme/app")).toBe("gitr_lab");
  });
});
