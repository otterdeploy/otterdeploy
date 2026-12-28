/**
 * Build on an operator's BuildKit and push from there.
 *
 * The usual path loads the image into this host's Docker and pushes it from
 * there. When BuildKit is another machine, that means the whole image crosses
 * the network twice and fills this host's disk on the way. Here BuildKit
 * pushes both tags itself and only the resulting digest comes back.
 *
 * Everything after the build then uses `<repo>:<tag>@sha256:…`. That names one
 * exact image: a rebuild of the same commit moves the tag, not this reference,
 * so every server runs what this build made, and so does a later rollback.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";

import type { BuildOutput } from "./buildx";
import type { LogSink } from "./log-stream";

import { assertGhcrAcceptsPush } from "./ghcr-write-check";
import { withRegistryAuth } from "./registry-auth";
import { type RegistryCredentialSource, resolvePushCredentials } from "./registry-credential";

/** The one field read out of buildx's `--metadata-file`. */
const buildMetadataSchema = z.object({
  "containerimage.digest": z.string().regex(/^sha256:[0-9a-f]{64}$/),
});

/** `<repo>:<tag>` pinned to the exact image a build pushed. */
export function pinnedImage(tag: string, digest: string): string {
  return `${tag}@${digest}`;
}

/**
 * Run `build` with its output going straight to the registry, and return the
 * digest that landed there.
 *
 * The credential is resolved here, when the build starts, not when it was
 * queued. BuildKit uses it at the end, and a token minted by the GitHub App
 * lasts an hour while a build is stopped after 45 minutes (handler.ts).
 */
export async function buildAndPush<T extends { shaTag: string }>(opts: {
  registry: RegistryCredentialSource;
  /** Where the image goes, such as `ghcr.io/acme/web`. */
  repository: string;
  sink: LogSink;
  build: (output: BuildOutput) => Promise<T>;
}): Promise<T & { digest: string }> {
  const credentials = await resolvePushCredentials(opts.registry);
  if (opts.registry.kind === "github-app") {
    await assertGhcrAcceptsPush(opts.repository, credentials);
  }
  opts.sink.system(`BuildKit pushes the image straight to ${credentials.host}`);
  return withRegistryAuth(credentials, async (env, dir) => {
    const metadataFile = join(dir, "metadata.json");
    const built = await opts.build({
      // No provenance: it would wrap the image in an index and record how the
      // build was called beside it. The pushed image stays what `docker push`
      // used to push.
      flags: ["--push", "--provenance=false", "--metadata-file", metadataFile],
      env,
      secrets: [credentials.password],
    });
    const metadata = buildMetadataSchema.parse(JSON.parse(await readFile(metadataFile, "utf8")));
    const digest = metadata["containerimage.digest"];
    opts.sink.system(`pushed ${pinnedImage(built.shaTag, digest)}`);
    return { ...built, digest };
  });
}
