/**
 * Where a remote BuildKit pushes the images of a compose stack: the repository
 * each service's own `image:` names, and the credential for it.
 */
import type { ParsedComposeService } from "@otterdeploy/api/stack/compose/types";

import { imageRegistry } from "@otterdeploy/api/swarm/registry-auth";
import { idSchema } from "@otterdeploy/shared/id";
import { splitRef } from "@otterdeploy/shared/image-ref";
import { Result } from "better-result";

import type { RegistryCredentialSource } from "./registry-credential";

import { RemoteBuildError } from "./errors";
import { registrySourceFor } from "./load";

/** Where a remote BuildKit puts one compose service's image. */
export interface ComposePushTarget {
  /** The repository of the service's own `image:`, without its tag. */
  imageRepository: string;
  registry: RegistryCredentialSource;
}

/**
 * The push target `image:` names, which is what `docker compose push` would
 * use, or why it cannot be one. Only asked when this install builds on another
 * machine: a stack built on this host stays in its Docker.
 */
export function composePushRepository(service: {
  name: string;
  image: string | null;
}): Result<string, RemoteBuildError> {
  const refuse = (problem: string) =>
    Result.err(
      new RemoteBuildError(
        `This install builds on a separate BuildKit machine, but ${problem}, so there is nowhere to ` +
          `put the image built for "${service.name}". Add \`image: <registry>/<repository>\` beside ` +
          `its \`build:\` and a matching registry credential, then deploy again.`,
      ),
    );
  if (!service.image) return refuse("the compose file names no image for this service");
  if (service.image.includes("$")) return refuse(`its image (${service.image}) holds a variable`);
  return Result.ok(splitRef(service.image.split("@")[0] ?? service.image).repo);
}

/** The registry each service's image goes to from a remote BuildKit, by
 *  service name, or the first reason one has none. */
export async function composePushTargets(
  services: readonly Pick<ParsedComposeService, "name" | "image">[],
  organizationId: string,
): Promise<Result<Map<string, ComposePushTarget>, RemoteBuildError>> {
  const targets = new Map<string, ComposePushTarget>();
  for (const service of services) {
    const repository = composePushRepository(service);
    if (repository.isErr()) return Result.err(repository.error);
    const registry = await Result.tryPromise({
      try: () =>
        registrySourceFor({
          host: imageRegistry(repository.value),
          organizationId: idSchema.organization.parse(organizationId),
        }),
      catch: (cause) =>
        new RemoteBuildError(
          `"${service.name}": ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
    });
    if (registry.isErr()) return Result.err(registry.error);
    targets.set(service.name, { imageRepository: repository.value, registry: registry.value });
  }
  return Result.ok(targets);
}
