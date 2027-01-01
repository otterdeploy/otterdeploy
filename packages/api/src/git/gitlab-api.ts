/**
 * Talking to one GitLab instance with a project or group access token.
 *
 * Every call goes through the shared outbound policy
 * (packages/shared/src/egress-policy.ts). A self-hosted GitLab is often on a
 * LAN or VPN address, which that policy refuses. The exception is as narrow as
 * it can be: an installation administrator allows the one configured host, and
 * only requests built here, for that host, carry the allowance. They are https
 * only and follow no redirects, so neither a changed DNS record (the
 * certificate would not match) nor an answer from GitLab can steer them to
 * another private service. Loopback, link-local, cloud metadata and the
 * control plane's own addresses stay refused.
 *
 * Nothing here throws for what GitLab answers: a refusal is a GitlabError whose
 * message says what to do about it.
 */
import {
  APPROVED_HOST_PRIVATE_RANGES,
  assertAllowedEgressUrl,
  egressFetch,
  EgressPolicyError,
  type EgressResponse,
  PRIVATE_METADATA_ADDRESSES,
  resolveEgressAddresses,
} from "@otterdeploy/shared/egress-policy";
import { Result, TaggedError } from "better-result";
import * as z from "zod";

import { controlPlaneEgressDenylist } from "../lib/egress-denylist";
import { egressAllowlist } from "../lib/egress-options";

const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface GitlabConnection {
  /** Hostname, with a port when it is not 443. */
  host: string;
  token: string;
  /** An installation administrator allowed this host a private address. */
  allowPrivateAddress: boolean;
}

/**
 *   - `token`: wrong, expired, revoked or missing a scope
 *   - `blocked`: the outbound policy refused the host
 *   - `missing`: GitLab does not know the thing asked for, or hides it
 *   - `unavailable`: GitLab could not be asked, or did not answer usefully
 */
export type GitlabErrorReason = "token" | "blocked" | "missing" | "unavailable";

export class GitlabError extends TaggedError("GitlabError")<{
  message: string;
  reason: GitlabErrorReason;
}>() {
  constructor(reason: GitlabErrorReason, message: string) {
    super({ reason, message });
  }
}

const REPLACE_TOKEN = "Create a new one and replace it in Workspace → Git providers.";
export const NEEDED_SCOPES = "It needs the scopes read_api and read_repository.";

/** The outbound policy for this one host. */
async function policyFor(connection: GitlabConnection) {
  const [denylist, allowlist] = await Promise.all([
    controlPlaneEgressDenylist(),
    egressAllowlist(),
  ]);
  return {
    denyHosts: denylist.blockedHosts,
    denyAddresses: [...denylist.blockedAddresses, ...PRIVATE_METADATA_ADDRESSES],
    allowAddresses: connection.allowPrivateAddress
      ? [...allowlist, ...APPROVED_HOST_PRIVATE_RANGES]
      : allowlist,
  };
}

function unreachable(connection: GitlabConnection, cause: unknown): GitlabError {
  const why = cause instanceof Error ? cause.message : String(cause);
  if (cause instanceof EgressPolicyError && cause.kind === "denied") {
    const hint = connection.allowPrivateAddress
      ? ""
      : " If this GitLab is on a private network, an installation administrator has to allow that when connecting it.";
    return new GitlabError(
      "blocked",
      `The outbound policy refused ${connection.host}: ${why}${hint}`,
    );
  }
  return new GitlabError("unavailable", `Could not reach GitLab at ${connection.host}: ${why}`);
}

/** What GitLab's own error body says. Both shapes it uses: `message` from the
 *  API, `error` + `error_description` from its token check. */
function reasonIn(body: string): string {
  const json = Result.try((): unknown => JSON.parse(body));
  const parsed = z
    .object({
      message: z.unknown(),
      error: z.unknown(),
      error_description: z.unknown(),
    })
    .partial()
    .safeParse(json.unwrapOr(null));
  if (!parsed.success) return "";
  const { message, error, error_description: description } = parsed.data;
  return [error, description, message].filter((part) => typeof part === "string").join(" ");
}

function refusal(status: number, body: string): GitlabError {
  const reason = reasonIn(body);
  if (status === 401) {
    if (/expired/i.test(reason)) {
      return new GitlabError("token", `The GitLab access token has expired. ${REPLACE_TOKEN}`);
    }
    if (/revoked/i.test(reason)) {
      return new GitlabError("token", `The GitLab access token was revoked. ${REPLACE_TOKEN}`);
    }
    return new GitlabError(
      "token",
      `GitLab did not accept the access token: it is wrong, expired or revoked. ${REPLACE_TOKEN}`,
    );
  }
  if (status === 403) {
    return new GitlabError(
      "token",
      /insufficient_scope/i.test(reason)
        ? `The GitLab access token is missing a scope. ${NEEDED_SCOPES}`
        : "GitLab refused this with the access token. Its role has to be Reporter or higher.",
    );
  }
  if (status === 400 || status === 404) {
    return new GitlabError("missing", `GitLab answered ${status}: ${reason || "not found"}`);
  }
  if (status >= 300 && status < 400) {
    return new GitlabError(
      "unavailable",
      "GitLab redirected the request. Check its address; if the project was moved or renamed, sync the connection in Workspace → Git providers.",
    );
  }
  return new GitlabError("unavailable", `GitLab answered ${status}`);
}

/** One GET below `/api/v4`. */
export async function gitlabGet<T>(
  connection: GitlabConnection,
  path: string,
  schema: z.ZodType<T>,
): Promise<Result<{ data: T; headers: EgressResponse["headers"] }, GitlabError>> {
  const sent = await Result.tryPromise({
    try: async () => {
      const response = await egressFetch(
        `https://${connection.host}/api/v4${path}`,
        { headers: { "PRIVATE-TOKEN": connection.token, Accept: "application/json" } },
        {
          ...(await policyFor(connection)),
          timeoutMs: TIMEOUT_MS,
          maxBytes: MAX_RESPONSE_BYTES,
          followRedirects: false,
        },
      );
      return { response, body: await response.text() };
    },
    catch: (cause) => unreachable(connection, cause),
  });
  if (sent.isErr()) return Result.err(sent.error);
  const { response, body } = sent.value;
  if (!response.ok) return Result.err(refusal(response.status, body));
  const parsed = schema.safeParse(Result.try((): unknown => JSON.parse(body)).unwrapOr(null));
  if (!parsed.success) {
    return Result.err(
      new GitlabError(
        "unavailable",
        `${connection.host} sent an answer that is not GitLab's. Check the address.`,
      ),
    );
  }
  return Result.ok({ data: parsed.data, headers: response.headers });
}

/** Most pages read of any list, at 100 entries each. */
const MAX_PAGES = 50;

/** Every page of a list, up to `maxPages`. `path` already has a query string. */
export async function gitlabList<T>(
  connection: GitlabConnection,
  path: string,
  item: z.ZodType<T>,
  maxPages = MAX_PAGES,
): Promise<Result<T[], GitlabError>> {
  const all: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const got = await gitlabGet(connection, `${path}&per_page=100&page=${page}`, z.array(item));
    if (got.isErr()) return Result.err(got.error);
    all.push(...got.value.data);
    if (got.value.data.length < 100) break;
  }
  return Result.ok(all);
}

/**
 * The address git has to dial for this host, checked against the same policy.
 * git resolves names itself, so without this a clone would skip the check.
 */
export async function approvedGitAddress(
  connection: GitlabConnection,
): Promise<Result<string, GitlabError>> {
  return Result.tryPromise({
    try: async () => {
      const policy = await policyFor(connection);
      const url = assertAllowedEgressUrl(`https://${connection.host}/`, policy);
      const [first] = await resolveEgressAddresses(url, policy);
      return first.address;
    },
    catch: (cause) => unreachable(connection, cause),
  });
}
