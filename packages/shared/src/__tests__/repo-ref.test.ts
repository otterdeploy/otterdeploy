import { describe, expect, test } from "bun:test";

import { isRepoHost, parseRepoRef, splitRepoPath } from "../repo-ref";

describe("parseRepoRef", () => {
  test("owner/name has no host, as every manifest written before", () => {
    expect(parseRepoRef("acme/app")).toEqual({ host: null, path: "acme/app" });
    // Two parts are never a host and a name, however much the first looks like one.
    expect(parseRepoRef("acme.io/app")).toEqual({ host: null, path: "acme.io/app" });
  });

  test("a host in front names a GitLab repository, at any depth of groups", () => {
    expect(parseRepoRef("git.example.com/acme/app")).toEqual({
      host: "git.example.com",
      path: "acme/app",
    });
    expect(parseRepoRef("Git.Example.com:8443/acme/tools/app")).toEqual({
      host: "git.example.com:8443",
      path: "acme/tools/app",
    });
  });

  test.each(["", "app", "/app", "acme/", "a//b", "acme/tools/app", "-x.com/a/b", "a b.com/c/d"])(
    "%p is neither",
    (ref) => {
      expect(parseRepoRef(ref)).toBeNull();
    },
  );
});

test("isRepoHost takes a hostname with an optional port and nothing around it", () => {
  for (const host of ["git.example.com", "git.example.com:8443", "localhost:8080"]) {
    expect(isRepoHost(host)).toBe(true);
  }
  for (const host of ["", "git", "https://git.example.com", "a@git.example.com", "x.com:99999"]) {
    expect(isRepoHost(host)).toBe(false);
  }
});

test("splitRepoPath keeps nested groups in the owner", () => {
  expect(splitRepoPath("acme/app")).toEqual({ owner: "acme", name: "app" });
  expect(splitRepoPath("acme/tools/app")).toEqual({ owner: "acme/tools", name: "app" });
  expect(splitRepoPath("app")).toBeNull();
  expect(splitRepoPath("acme/")).toBeNull();
});
