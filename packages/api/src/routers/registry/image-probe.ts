/**
 * Can this login read this image? Asked of the registry itself, with the same
 * two steps a pull makes: get a token, then ask for the manifest.
 *
 * The second step is the point. ghcr.io hands a token to a login that may not
 * read the package and refuses only when it is used, so an accepted login says
 * nothing about an image. A HEAD request, which downloads nothing and does not
 * count against Docker Hub's pull limit.
 */
import type { RegistryAuth } from "../../swarm/image-pull";

import { MANIFEST_ACCEPT, registryRequest } from "./list-tags";
import { parseImageRef, registryApiHost } from "./tag-parse";

/**
 * `unknown` covers everything that is not an answer about access: a registry
 * this host cannot reach (its nodes might), a tag that does not exist, a rate
 * limit. Callers carry on then; the pull itself will say more.
 */
export type ImageAccess = "readable" | "refused" | "unknown";

/** The tag or digest a reference points at. A digest wins, as it does for a
 *  pull; neither means `latest`. PURE. */
export function imageReference(image: string): string {
  const [name = "", digest] = image.trim().split("@");
  if (digest) return digest;
  const colon = name.lastIndexOf(":");
  return colon > name.lastIndexOf("/") ? name.slice(colon + 1) : "latest";
}

export async function probeImage(image: string, auth: RegistryAuth | null): Promise<ImageAccess> {
  const ref = parseImageRef(image);
  if (!ref) return "unknown";
  const apiHost = registryApiHost(ref.host);
  const answered = await registryRequest({
    host: ref.host,
    repository: ref.repository,
    url: `https://${apiHost}/v2/${ref.repository}/manifests/${imageReference(image)}`,
    credentials: auth,
    method: "HEAD",
    headers: { accept: MANIFEST_ACCEPT },
  });
  const status = answered.isOk() ? answered.value.response.status : answered.error.status;
  if (status === 401 || status === 403) return "refused";
  return answered.isOk() && answered.value.response.ok ? "readable" : "unknown";
}
