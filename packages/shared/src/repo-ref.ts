/**
 * How a repository is named in a manifest.
 *
 *   owner/name                    a GitHub repository, or a public one that was
 *                                 connected by its URL
 *   git.example.com/group/name    a repository on a connected GitLab, groups
 *                                 nested as deep as they are
 *
 * The same `group/name` can exist on both, so a GitLab repository always
 * carries its host. Pure string work: the web app and the API share it.
 */

export interface RepoRef {
  /** Null for the host-less form. */
  host: string | null;
  /** `owner/name`, or `group/…/name`. */
  path: string;
}

/** A DNS name with at least one dot, or any name with an explicit port. */
const HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?:\d{1,5})$/i;

/** True for a hostname, optionally with a port: what `https://` is put before. */
export function isRepoHost(value: string): boolean {
  return value.length <= 253 + 6 && HOST.test(value) && URL.canParse(`https://${value}/`);
}

/** Read a manifest's `repo`, or null when it is neither form. */
export function parseRepoRef(ref: string): RepoRef | null {
  const parts = ref.split("/");
  if (parts.length < 2 || parts.some((part) => part.trim() === "")) return null;
  if (parts.length === 2) return { host: null, path: ref };
  const [host, ...path] = parts;
  if (!host || !isRepoHost(host)) return null;
  return { host: host.toLowerCase(), path: path.join("/") };
}

/** Split `group/…/name` into its owner (everything before the name) and name. */
export function splitRepoPath(path: string): { owner: string; name: string } | null {
  const cut = path.lastIndexOf("/");
  const owner = path.slice(0, Math.max(cut, 0));
  const name = path.slice(cut + 1);
  return owner && name ? { owner, name } : null;
}
