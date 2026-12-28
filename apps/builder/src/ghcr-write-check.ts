/**
 * Ask ghcr.io whether the GitHub App's token may push, before a build that
 * ends in a push.
 *
 * ghcr.io hands an App's token out like any other and only turns it away at
 * the first real request. GitHub supports a personal access token (classic)
 * there and nothing else outside Actions, so an App with every `packages`
 * permission can still be refused, after a whole build.
 *
 * The check opens an upload and drops it again, which is how other registry
 * clients test this too. Only a clear 401 or 403 counts as a refusal; anything
 * else leaves the answer to the push itself.
 */
import { GHCR_HOST } from "@otterdeploy/api/git/ghcr-policy";
import { Result } from "better-result";
import * as z from "zod";

import type { PushCredentials } from "./docker-push";

import { GHCR_TOKEN_ADVICE } from "./push-failure";

const TIMEOUT_MS = 10_000;
const tokenSchema = z.object({ token: z.string().min(1) });
const isRefusal = (status: number) => status === 401 || status === 403;

/** Whether ghcr.io clearly refuses a push to `path` (`acme/web`). */
async function refusesPush(path: string, credentials: PushCredentials): Promise<boolean> {
  const request = (url: string | URL, authorization: string, method = "GET") =>
    fetch(url, {
      method,
      headers: { authorization },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  const { username, password } = credentials;
  const basic = Buffer.from(`${username}:${password}`).toString("base64");
  const issued = await request(
    `https://${GHCR_HOST}/token?service=${GHCR_HOST}&scope=repository:${path}:pull,push`,
    `Basic ${basic}`,
  );
  if (!issued.ok) return isRefusal(issued.status);

  const bearer = `Bearer ${tokenSchema.parse(await issued.json()).token}`;
  const uploads = new URL(`https://${GHCR_HOST}/v2/${path}/blobs/uploads/`);
  const opened = await request(uploads, bearer, "POST");
  const location = opened.headers.get("location");
  if (opened.ok && location) {
    const upload = new URL(location, uploads);
    // Best effort: an upload nobody finishes expires on its own.
    if (upload.origin === uploads.origin) {
      await Result.tryPromise(() => request(upload, bearer, "DELETE"));
    }
  }
  return isRefusal(opened.status);
}

/** Throws, naming the image, the registry and the login, when the App's token
 *  may not push to `repository` (`ghcr.io/acme/web`). */
export async function assertGhcrAcceptsPush(
  repository: string,
  credentials: PushCredentials,
): Promise<void> {
  const path = repository.slice(GHCR_HOST.length + 1);
  const refused = await Result.tryPromise(() => refusesPush(path, credentials));
  if (refused.isOk() && refused.value) {
    throw new Error(
      `${GHCR_HOST} refused to let Otterdeploy push ${repository} with the GitHub App's login. ${GHCR_TOKEN_ADVICE}`,
    );
  }
}
