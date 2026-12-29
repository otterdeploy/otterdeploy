import type * as z from "zod";

import { Result } from "better-result";

import { describeFailure } from "./netbird-wire";
import { MeshProviderError } from "./types";
const REQUEST_TIMEOUT_MS = 15_000;

export interface NetbirdClientOptions {
  /** Management API base, e.g. https://api.netbird.io or a self-hosted URL. */
  managementUrl: string;
  /** Personal access token (plaintext, decrypt at the call site). */
  token: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

/** Strip a trailing slash and any trailing `/api` so callers may paste either
 *  `https://netbird.example.com` or `https://netbird.example.com/api`. */
export function normalizeManagementUrl(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api$/i, "");
}

export class NetbirdHttp {
  protected readonly base: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: NetbirdClientOptions) {
    this.base = normalizeManagementUrl(options.managementUrl);
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Reachability/shape failures share one channel: status null = not HTTP. */
  protected fail(message: string): MeshProviderError {
    return new MeshProviderError({ provider: "netbird", status: null, message });
  }

  /** HTTP round-trip + JSON decode, no shape claims. `undefined` = no body
   *  (204, or the empty 200 DELETE sends). Validation happens in {@link request}. */
  private async requestRaw(
    path: string,
    init?: { method?: string; body?: unknown },
  ): Promise<unknown> {
    const url = `${this.base}/api${path}`;
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const sent = await Result.tryPromise({
      try: () =>
        this.fetchImpl(url, {
          method: init?.method ?? "GET",
          redirect: "error",
          signal,
          headers: {
            Authorization: "Token " + this.token,
            Accept: "application/json",
            ...(init?.body ? { "Content-Type": "application/json" } : {}),
          },
          body: init?.body ? JSON.stringify(init.body) : undefined,
        }),
      catch: () =>
        this.fail(
          signal.aborted
            ? "NetBird management request timed out."
            : "Could not reach the NetBird management server. Check the URL and connectivity.",
        ),
    });
    if (sent.isErr()) throw sent.error;
    const response = sent.value;
    if (!response.ok) {
      throw new MeshProviderError({
        provider: "netbird",
        status: response.status,
        message: await describeFailure(response, this.base),
      });
    }
    // DELETE returns 200 with an empty body.
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (!text) return undefined;
    const decoded = Result.try((): unknown => JSON.parse(text));
    if (decoded.isErr()) throw this.fail("Invalid JSON from NetBird.");
    return decoded.value;
  }

  /** {@link requestRaw} + boundary parse. `undefined` = no body; a body that
   *  fails validation surfaces as a MeshProviderError like every other failure. */
  protected async request<T>(
    path: string,
    schema: z.ZodType<T>,
    init?: { method?: string; body?: unknown },
  ): Promise<T | undefined> {
    const decoded = await this.requestRaw(path, init);
    if (decoded === undefined) return undefined;
    const parsed = schema.safeParse(decoded);
    if (!parsed.success) {
      throw this.fail(
        `The NetBird management server at ${this.base} returned an unexpected response shape for ${path}.`,
      );
    }
    return parsed.data;
  }

  /** A call whose response body (if any) is irrelevant: fire, decode, discard. */
  protected async requestVoid(path: string, init?: { method?: string; body?: unknown }) {
    await this.requestRaw(path, init);
  }
}
