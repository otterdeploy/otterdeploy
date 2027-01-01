/** Which updates may skip the rollout: a move between hosts, and nothing else. */
import { describe, expect, it } from "vite-plus/test";

import type { Change } from "../../../stack/manifest";

import { movesHostOnly } from "../manifest-source-switch";

const update = (fields: Record<string, { from: string | null; to: string | null }>): Change => ({
  kind: "update",
  resource: "service",
  name: "api",
  details: { fields },
});
const toGitlab = { from: "acme/app", to: "git.example.com/acme/app" };

describe("movesHostOnly", () => {
  it("is a repo on another host, with or without another branch", () => {
    expect(movesHostOnly(update({ repo: toGitlab }))).toBe(true);
    expect(movesHostOnly(update({ repo: { from: toGitlab.to, to: toGitlab.from } }))).toBe(true);
    expect(movesHostOnly(update({ repo: toGitlab, branch: { from: null, to: "main" } }))).toBe(
      true,
    );
  });

  it("is not a change on one host, which goes on as before", () => {
    expect(movesHostOnly(update({ repo: { from: "acme/app", to: "acme/other" } }))).toBe(false);
    expect(movesHostOnly(update({ branch: { from: "main", to: "next" } }))).toBe(false);
  });

  it("is not a move with anything else the container has to see", () => {
    expect(movesHostOnly(update({ repo: toGitlab, replicas: { from: "1", to: "2" } }))).toBe(false);
    const withEnv = update({ repo: toGitlab });
    withEnv.details = { ...withEnv.details, hasEnvChanges: true };
    expect(movesHostOnly(withEnv)).toBe(false);
  });

  it("is not the first repo of a service that had none", () => {
    expect(movesHostOnly(update({ repo: { from: null, to: toGitlab.to } }))).toBe(false);
  });
});
