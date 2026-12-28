/**
 * Docker Registry HTTP API v2 tag listing for the create-wizard's tag
 * browser.
 *
 * Flow (per https://distribution.github.io/distribution/spec/api/):
 *
 *   1. GET https://<apiHost>/v2/<repository>/tags/list?n=<limit>
 *      200 → done (no auth registry).
 *      401 → follow the WWW-Authenticate challenge exactly like the
 *      testConnection probe, but with a `repository:<name>:pull` scope.
 *      Anonymous token exchange works for public images (Docker Hub,
 *      public GHCR); stored credentials ride along as basic auth for
 *      private repositories.
 *   2. For the first few tags, GET the manifest to enrich with the
 *      content digest (Docker-Content-Digest header) and: when the
 *      response is a single-arch image manifest. The compressed image
 *      size (config + layer sizes). Multi-arch indexes only expose
 *      per-platform sizes behind another round-trip, so size is
 *      honestly omitted for them rather than guessed.
 *
 * `host`/`apiHost` here is tenant-supplied (a registry credential's host
 * field, or an image ref's host segment). Every network call goes through
 * {@link egressFetch}, which resolves and validates every address (denying
 * loopback/private/link-local/metadata ranges by default, plus the control
 * plane's own identity unconditionally) and pins the connection to the
 * validated address. See packages/shared/src/egress-policy.ts.
 *
 * The pure ref/response parsers live in tag-parse.ts (re-exported here);
 * credential lookup lives in queries.ts; index.ts glues.
 */

import type { EgressResponse } from "@otterdeploy/shared/egress-policy";

import { egressFetch, EgressPolicyError } from "@otterdeploy/shared/egress-policy";
import { omitUndefined } from "@otterdeploy/shared/object";
import { Result, TaggedError } from "better-result";

import { controlPlaneEgressDenylist } from "../../lib/egress-denylist";
import { egressAllowlist } from "../../lib/egress-options";
import { type RegistryLogin, registryRefusal } from "../../lib/registry-login";
import { imageSizeFromManifest, parseTagsBody, registryApiHost, hasNextPage } from "./tag-parse";
import { parseAuthChallenge, buildTokenUrl, tokenFromBody } from "./test-connection";

export {
  hasNextPage,
  imageSizeFromManifest,
  parseImageRef,
  parseTagsBody,
  registryApiHost,
  type ImageRef,
} from "./tag-parse";

/** Max tags returned per call. The wizard browser is a picker, not a mirror. */
export const TAG_PAGE_LIMIT = 50;
/** How many tags get the extra manifest round-trip for digest/size. */
const TAG_META_LIMIT = 12;

const FETCH_TIMEOUT_MS = 10_000;

export const MANIFEST_ACCEPT = [
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.index.v1+json",
].join(", ");

class RegistryTagsError extends TaggedError("RegistryTagsError")<{
  message: string;
  status: number | undefined;
}>() {}

export interface TagInfo {
  name: string;
  /** Content digest (`sha256:…`) when the manifest lookup succeeded. */
  digest?: string;
  /** Compressed image size (config + layers) for single-arch manifests. */
  sizeBytes?: number;
}

export interface TagListing {
  tags: TagInfo[];
  /** True when the registry has more tags than the page limit. */
  truncated: boolean;
}

function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

async function timedFetch(
  host: string,
  url: string,
  headers?: Record<string, string>,
  method?: "GET" | "HEAD",
): Promise<Result<EgressResponse, RegistryTagsError>> {
  try {
    const denylist = await controlPlaneEgressDenylist();
    const res = await egressFetch(url, omitUndefined({ headers, method }), {
      maxRedirects: 5,
      maxBytes: 10 * 1024 * 1024,
      timeoutMs: FETCH_TIMEOUT_MS,
      denyHosts: denylist.blockedHosts,
      denyAddresses: denylist.blockedAddresses,
      allowAddresses: await egressAllowlist(),
    });
    return Result.ok(res);
  } catch (err) {
    const message =
      err instanceof EgressPolicyError
        ? err.message
        : err instanceof DOMException && err.name === "TimeoutError"
          ? `Timed out after ${FETCH_TIMEOUT_MS / 1000}s waiting for ${host}`
          : `Could not reach ${host}: ${err instanceof Error ? err.message : "network error"}`;
    return Result.err(new RegistryTagsError({ status: undefined, message }));
  }
}

/** Honest message for a failed tags/token response. */
function statusError(input: {
  host: string;
  repository: string;
  status: number;
  login: RegistryLogin;
}): RegistryTagsError {
  const { host, repository, status, login } = input;
  if (status === 401 || status === 403) {
    return new RegistryTagsError({
      status,
      message: registryRefusal({ host, image: `${host}/${repository}`, login }),
    });
  }
  if (status === 404) {
    return new RegistryTagsError({
      status,
      message: `${repository} was not found on ${host}. Check the image name (private repositories can also read as 404)`,
    });
  }
  if (status === 429) {
    return new RegistryTagsError({
      status,
      message: `${host} rate-limited the request (429): try again in a bit, or add a registry credential to raise the limit`,
    });
  }
  return new RegistryTagsError({
    status,
    message: `${host} responded ${status} to the tag listing`,
  });
}

/**
 * Follow a 401's WWW-Authenticate challenge and return the Authorization
 * header value for retrying: bearer token exchange (anonymous when no
 * credentials) or plain basic auth.
 */
async function authorize(input: {
  host: string;
  repository: string;
  wwwAuthenticate: string | null;
  credentials: RegistryCredentials | null;
}): Promise<Result<string, RegistryTagsError>> {
  const { host, repository, credentials } = input;
  const challenge = parseAuthChallenge(input.wwwAuthenticate);
  if (!challenge) {
    return Result.err(
      new RegistryTagsError({
        // Not an answer about this login, so not a refusal of it.
        status: undefined,
        message: `${host} returned 401 without an auth challenge this client can follow`,
      }),
    );
  }

  if (challenge.scheme === "basic") {
    if (!credentials) return Result.err(refusedWith(401));
    return Result.ok(basicAuthHeader(credentials.username, credentials.password));
  }

  let tokenUrl: string;
  try {
    tokenUrl = buildTokenUrl({
      ...challenge,
      // The bare challenge may carry no scope. Ask for pull on this repo.
      scope: challenge.scope ?? `repository:${repository}:pull`,
    });
  } catch {
    return Result.err(
      new RegistryTagsError({
        // Not an answer about this login, so not a refusal of it.
        status: undefined,
        message: `${host} sent a malformed auth challenge (realm "${challenge.realm}" is not a URL)`,
      }),
    );
  }

  const tokenRes = await timedFetch(
    host,
    tokenUrl,
    credentials
      ? { authorization: basicAuthHeader(credentials.username, credentials.password) }
      : undefined,
  );
  if (tokenRes.isErr()) return Result.err(tokenRes.error);
  if (!tokenRes.value.ok) {
    return Result.err(refusedWith(tokenRes.value.status));
  }
  const token = tokenFromBody(await tokenRes.value.json().catch(() => null));
  if (token === undefined) {
    return Result.err(
      new RegistryTagsError({
        status: tokenRes.value.status,
        message: `${host}'s token endpoint answered 200 but returned no token`,
      }),
    );
  }
  return Result.ok(`Bearer ${token}`);
}

interface RegistryCredentials {
  username: string;
  password: string;
}

/** A status with no wording yet: only the caller knows which login it was. */
const refusedWith = (status: number) =>
  new RegistryTagsError({ status, message: `the registry answered ${status}` });

/**
 * One registry API request, following its auth challenge the way a pull does:
 * try, and on a 401 get a token for this repository (anonymously without
 * credentials) and try again. Ok is whatever the registry finally answered.
 */
export async function registryRequest(input: {
  host: string;
  repository: string;
  url: string;
  credentials: RegistryCredentials | null;
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
}): Promise<
  Result<{ response: EgressResponse; authorization: string | undefined }, RegistryTagsError>
> {
  const { host, repository, url, credentials, method, headers } = input;
  const first = await timedFetch(host, url, headers, method);
  if (first.isErr()) return Result.err(first.error);
  if (first.value.status !== 401) {
    return Result.ok({ response: first.value, authorization: undefined });
  }
  const authorized = await authorize({
    host,
    repository,
    wwwAuthenticate: first.value.headers.get("www-authenticate"),
    credentials,
  });
  if (authorized.isErr()) return Result.err(authorized.error);
  const authorization = authorized.value;
  const second = await timedFetch(host, url, { ...headers, authorization }, method);
  return second.map((response) => ({ response, authorization }));
}

/** Enrich up to TAG_META_LIMIT tags with digest/size via manifest GETs.
 *  Best-effort: a failed lookup leaves the tag bare rather than failing
 *  the whole listing. */
async function enrichTags(input: {
  apiHost: string;
  repository: string;
  names: string[];
  authorization: string | undefined;
}): Promise<TagInfo[]> {
  const { apiHost, repository, names, authorization } = input;
  return Promise.all(
    names.map(async (name, i): Promise<TagInfo> => {
      if (i >= TAG_META_LIMIT) return { name };
      const res = await timedFetch(
        apiHost,
        `https://${apiHost}/v2/${repository}/manifests/${encodeURIComponent(name)}`,
        omitUndefined({ accept: MANIFEST_ACCEPT, authorization }),
      );
      if (res.isErr() || !res.value.ok) return { name };
      const digest = res.value.headers.get("docker-content-digest") ?? undefined;
      const body = await res.value.json().catch(() => null);
      const sizeBytes = imageSizeFromManifest(body);
      return { name, ...omitUndefined({ digest, sizeBytes }) };
    }),
  );
}

/**
 * List a repository's tags, with whatever login a pull of it would use.
 * Failures come back as typed errors with operator-readable messages: rate
 * limits, private repos, and unreachable hosts each say what actually
 * happened.
 */
export async function fetchRegistryTags(input: {
  host: string;
  repository: string;
  credentials: RegistryCredentials | null;
  /** Which login those are, for the message when they are refused. */
  login: RegistryLogin;
}): Promise<Result<TagListing, RegistryTagsError>> {
  const { host, repository, credentials, login } = input;
  const apiHost = registryApiHost(host);
  const listed = await registryRequest({
    host,
    repository,
    url: `https://${apiHost}/v2/${repository}/tags/list?n=${TAG_PAGE_LIMIT}`,
    credentials,
  });
  if (listed.isErr()) {
    const { status } = listed.error;
    return Result.err(
      status === 401 || status === 403
        ? statusError({ host, repository, status, login })
        : listed.error,
    );
  }
  const { response, authorization } = listed.value;
  if (!response.ok) {
    return Result.err(statusError({ host, repository, status: response.status, login }));
  }

  const body = await response.json().catch(() => null);
  const names = parseTagsBody(body);
  if (names === null) {
    return Result.err(
      new RegistryTagsError({
        status: response.status,
        message: `${apiHost} answered the tag listing with an unexpected body`,
      }),
    );
  }

  const truncated = hasNextPage(response.headers.get("link")) || names.length > TAG_PAGE_LIMIT;
  const page = names.slice(0, TAG_PAGE_LIMIT);
  const tags = await enrichTags({ apiHost, repository, names: page, authorization });
  return Result.ok({ tags, truncated });
}
