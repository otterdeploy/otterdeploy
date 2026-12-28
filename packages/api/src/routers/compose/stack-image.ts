/**
 * The image one compose service runs: its own `image:`, else what the builder
 * made for its `build:`.
 *
 * One case turns that around. When a remote BuildKit builds a service, its
 * `image:` is where the result is PUSHED, and the builder records the exact
 * image it pushed there (`<repo>:<tag>@sha256:…`). Running the bare `image:`
 * would then run whatever that tag points at when each server happens to pull.
 */
export function stackServiceImage(
  service: { image: string | null },
  built: string | undefined,
): string | null {
  if (built?.includes("@sha256:")) return built;
  return service.image ?? built ?? null;
}
