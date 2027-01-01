import { parseRepoRef } from "@otterdeploy/shared/repo-ref";

/**
 * Web URL for a repository a service builds from, so the UI can link out to the
 * source instead of only naming it.
 *
 * A GitLab repository is named with its host, so it links there whatever `kind`
 * says. The switch keeps the other assumption visible: an unknown kind returns
 * null and the caller renders no link rather than guessing a host and shipping
 * a dead one.
 */

export function repoWebUrl(kind: string | null | undefined, fullName: string): string | null {
  const repo = fullName.trim().replace(/\.git$/, "");
  const ref = parseRepoRef(repo);
  if (ref?.host) return `https://${ref.host}/${ref.path}`;
  // owner/repo, anything else (empty, a bare name, a full URL someone pasted)
  // isn't something we can safely turn into a link.
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  switch (kind) {
    case "github":
      return `https://github.com/${repo}`;
    default:
      return null;
  }
}

/** Is this a repository on a connected GitLab? Those carry their host. */
export function isGitlabRef(ref: string): boolean {
  return (parseRepoRef(ref.trim())?.host ?? null) !== null;
}
