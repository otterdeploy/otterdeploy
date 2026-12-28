/** What ghcr.io needs. A GitHub App's token is not it. */
export const GHCR_TOKEN_ADVICE =
  "Add a ghcr.io credential under Registries, with a GitHub personal access token (classic) that has write:packages.";

/**
 * Read a rejected push out of a buildx log.
 *
 * When BuildKit pushes the image itself, the push is the last part of the
 * build command. A registry that turns it away then looks like a failed build,
 * and "exit 1" sends the operator to their Dockerfile.
 */
export function describePushFailure(tail: string): string | null {
  const match = /failed to push ([^\s:]+(?::\d+)?\/[^\s:]+)[^\s]*:?\s*([^\n]*)/i.exec(tail);
  if (!match) return null;
  const [, repository, detail = ""] = match;
  const denied = /\b40[13]\b|unauthorized|forbidden|denied|insufficient_scope/i.test(detail);
  const advice = repository?.startsWith("ghcr.io/")
    ? GHCR_TOKEN_ADVICE
    : "Check the credential for that registry under Registries, and that it may write to this repository.";
  return (
    `the image was built, but ${repository} did not accept it` +
    (detail ? ` (${detail.trim().slice(0, 300)})` : "") +
    (denied
      ? `. ${advice}`
      : ". The BuildKit machine pushes the image, so it has to be able to reach that registry.")
  );
}
