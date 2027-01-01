/** Telling GitLab rows from GitHub's, and never mistaking one for the other. */
import { idSchema } from "@otterdeploy/shared/id";
import { describe, expect, it } from "vite-plus/test";

import {
  gitlabRepoKey,
  hostKeyOf,
  isGitlabInstallation,
  manifestRepoRef,
  needsCloneLogin,
  newGitlabInstallationKey,
  repoBelongsTo,
} from "../gitlab-ids";

const mine = idSchema.organization.parse("org_mine");
const theirs = idSchema.organization.parse("org_theirs");
const onGitlab = {
  providerRepoId: gitlabRepoKey({ organizationId: mine, host: "git.example.com", projectId: 7 }),
  fullName: "acme/tools/app",
  cloneUrl: "https://git.example.com/acme/tools/app.git",
  isPrivate: false,
};
const onGithub = {
  providerRepoId: "R_kgDOabc",
  fullName: "acme/app",
  cloneUrl: "https://github.com/acme/app.git",
  isPrivate: false,
};

it("marks a GitLab connection, and nothing GitHub issues", () => {
  expect(isGitlabInstallation(newGitlabInstallationKey())).toBe(true);
  expect(isGitlabInstallation("48213377")).toBe(false);
  expect(isGitlabInstallation(null)).toBe(false);
});

describe("hostKeyOf", () => {
  it("leaves GitHub's answer alone: null is an anonymous read", () => {
    expect(hostKeyOf(onGithub, "42")).toBe("42");
    expect(hostKeyOf(onGithub, null)).toBeNull();
  });

  it("never lets a GitLab repository without a connection be read from GitHub", () => {
    expect(hostKeyOf(onGitlab, "gitlab:1")).toBe("gitlab:1");
    expect(isGitlabInstallation(hostKeyOf(onGitlab, null))).toBe(true);
  });
});

it("a GitLab repository always logs in, a public GitHub one never", () => {
  expect(needsCloneLogin(onGitlab)).toBe(true);
  expect(needsCloneLogin(onGithub)).toBe(false);
  expect(needsCloneLogin({ ...onGithub, isPrivate: true })).toBe(true);
});

it("names a repository for the manifest with its host only on GitLab", () => {
  expect(manifestRepoRef(onGitlab)).toBe("git.example.com/acme/tools/app");
  expect(manifestRepoRef(onGithub)).toBe("acme/app");
});

it("without a connection, a GitLab repository stays with its organization", () => {
  const orphan = { ...onGitlab, installationId: null };
  expect(repoBelongsTo(orphan, null, mine)).toBe(true);
  expect(repoBelongsTo(orphan, null, theirs)).toBe(false);
  // A public-URL row is everybody's, as it was.
  expect(repoBelongsTo({ ...onGithub, installationId: null }, null, theirs)).toBe(true);
  // With one, the connection's owner decides.
  const connected = { ...onGithub, installationId: "gti_1" };
  expect(repoBelongsTo(connected, mine, mine)).toBe(true);
  expect(repoBelongsTo(connected, mine, theirs)).toBe(false);
});
