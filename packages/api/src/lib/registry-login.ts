/**
 * Which login a registry request was made with, and how to say so.
 *
 * "unauthorized" on its own sends people to the wrong credential: a stored one
 * that cannot see this repository, the workspace's GitHub App, and no login at
 * all fail with the same word and are fixed in three different places. PURE,
 * and never holds a secret.
 */
import { GHCR_HOST } from "../git/ghcr-policy";

export type RegistryLogin =
  | { kind: "stored"; name: string; username: string }
  | { kind: "github-app" }
  | { kind: "anonymous" };

/** The login as part of a sentence: "... with <this>". */
function describeLogin(login: RegistryLogin): string {
  if (login.kind === "stored") return `the stored login "${login.name}" (${login.username})`;
  return login.kind === "github-app" ? "the workspace's GitHub App" : "no login";
}

/**
 * GitHub documents one login for its registry outside of Actions: a personal
 * access token (classic). An App's installation token is accepted at the door
 * (its token endpoint answers 200) and then refused the image, whatever
 * packages permission it carries.
 */
const GHCR_TOKEN_ADVICE =
  "GitHub's registry only supports a personal access token (classic) for private images. " +
  "Create one with the read:packages scope (write:packages if Otterdeploy also builds the image) " +
  `and add it for ${GHCR_HOST} under Registries`;

function advice(host: string, login: RegistryLogin): string {
  if (login.kind === "stored") {
    return "Check that this login may read the image, or replace it under Registries";
  }
  // Registries answer the same for a private image and for a misspelt one.
  return `Check the image name. ${host === GHCR_HOST ? GHCR_TOKEN_ADVICE : `If the image is private, add a login for ${host} under Registries`}`;
}

/** What a registry refused, which login it refused, and what to do about it. */
export function registryRefusal(input: {
  host: string;
  image: string;
  login: RegistryLogin;
}): string {
  const { host, image, login } = input;
  return `${host} refused to let Otterdeploy read ${image} with ${describeLogin(login)}. ${advice(host, login)}.`;
}

/** Does this error text say the registry turned the login away? */
export function isRegistryRefusal(message: string): boolean {
  return /unauthorized|authentication required|access (?:to the resource is|forbidden|is) ?denied|pull access denied|no basic auth credentials|\bdenied\b|\b40[13]\b/i.test(
    message,
  );
}
