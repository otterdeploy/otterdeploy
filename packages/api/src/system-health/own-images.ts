/**
 * The images automatic cleanup may delete.
 *
 * Nobody confirms an automatic cleanup, and Docker cannot say whether an unused
 * image could be pulled again: one built on the host, or kept there for another
 * tool to start on demand, looks exactly like a leftover. So a cleanup no person
 * asked for takes only what otterdeploy itself put on the host: superseded
 * platform releases, and old builds of deployed services. Untagged layers go
 * too; nothing can be started from them by name.
 */
import type { DockerError, Filters } from "@otterdeploy/docker";
import type { Result } from "better-result";

import { env } from "@otterdeploy/env/server";

import { isLocalImage } from "../swarm/local-image-placement";

/** Every image a release is made of, by name under the configured registry. */
export const RELEASE_IMAGES = ["server", "builder", "caddy"];

type Reply<T> = Promise<Result<T, DockerError>>;

/** The part of the Docker client the cleanup uses. */
interface ImageHost {
  system: { df(): Reply<{ LayersSize: number }> };
  containers: { list(options: { all: boolean }): Reply<{ ImageID: string }[]> };
  images: {
    list(): Reply<{ Id: string; RepoTags: string[] | null }[]>;
    prune(options: { filters: Filters }): Reply<unknown>;
    getImage(tag: string): { remove(): Reply<unknown> };
  };
}

/** The repository part of `repo:tag`; a registry port is not a tag. */
function repositoryOf(tag: string): string {
  const colon = tag.lastIndexOf(":");
  return colon > tag.lastIndexOf("/") ? tag.slice(0, colon) : tag;
}

/** Whether otterdeploy put this tag on the host. The release names are matched
 *  whole: `registry` can be an organization's own, holding its other images. */
export function isOwnImageTag(tag: string, registry: string): boolean {
  if (isLocalImage(tag)) return true;
  const repository = repositoryOf(tag);
  return RELEASE_IMAGES.some((name) => repository === `${registry}/${name}`);
}

/** Bytes all image layers take, as Docker counts them: shared layers once. */
async function layerBytes(docker: ImageHost): Promise<number | null> {
  const usage = await docker.system.df();
  return usage.isOk() ? usage.value.LayersSize : null;
}

/** Delete otterdeploy's own unused images and untagged layers; returns the
 *  bytes freed. */
export async function reclaimOwnImages(docker: ImageHost): Promise<number> {
  const before = await layerBytes(docker);
  const [images, containers] = await Promise.all([
    docker.images.list(),
    docker.containers.list({ all: true }),
  ]);
  if (images.isErr()) throw images.error;
  if (containers.isErr()) throw containers.error;

  const inUse = new Set(containers.value.map((c) => c.ImageID));
  for (const image of images.value) {
    // Every name must be ours: a tag somebody added keeps the image.
    const tags = image.RepoTags ?? [];
    if (tags.length === 0 || inUse.has(image.Id)) continue;
    if (!tags.every((tag) => isOwnImageTag(tag, env.OTTERDEPLOY_REGISTRY))) continue;
    // By name and without force: Docker refuses one a container took since.
    for (const tag of tags) await docker.images.getImage(tag).remove();
  }

  const untagged = await docker.images.prune({ filters: { dangling: ["true"] } });
  if (untagged.isErr()) throw untagged.error;

  const after = await layerBytes(docker);
  return before === null || after === null ? 0 : Math.max(0, before - after);
}
