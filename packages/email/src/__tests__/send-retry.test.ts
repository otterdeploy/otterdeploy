/**
 * What `sendEmail` asks of the SDK, checked against the requests that leave the
 * process: a rate-limited send is retried, a lasting failure carries the
 * provider's own reason, and nothing but the provider is ever contacted (the
 * SDK reports usage to its authors unless told not to).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";

/* oxlint-disable-next-line node/no-process-env -- test env setup boundary, before the dynamic import below */
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/test";
/* oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above) */
process.env.REDIS_URL ??= "redis://127.0.0.1:1";
/* oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above) */
process.env.BETTER_AUTH_URL ??= "http://127.0.0.1:3000";
/* oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above) */
process.env.BETTER_AUTH_SECRET ??= "test-secret-test-secret-test-secret-0123456789";
/* oxlint-disable-next-line node/no-process-env -- test env setup boundary (see above) */
process.env.CORS_ORIGIN ??= "http://127.0.0.1:3000";

const { EMAIL_SEND_RETRIES, sendEmail } = await import("../client");

const realFetch = globalThis.fetch;
const hosts: string[] = [];

/** Answer the next sends with these statuses, then succeed. */
function provider(...statuses: number[]) {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        hosts.push(new URL(input instanceof Request ? input.url : String(input)).host);
        const status = statuses.shift() ?? 200;
        return status === 200
          ? Response.json({ id: "email_1" })
          : Response.json({ message: "Too many requests." }, { status });
      },
      { preconnect: realFetch.preconnect },
    ),
  );
}

const send = () =>
  sendEmail({
    to: "a@example.test",
    from: "b@example.test",
    subject: "s",
    text: "t",
    apiKey: "re_x",
  });

afterEach(() => {
  hosts.length = 0;
  globalThis.fetch = realFetch;
});

describe("sendEmail", () => {
  test("a rate-limited send is retried and delivered, and only the provider is contacted", async () => {
    provider(429);
    expect(await send()).toEqual({ success: true, data: { id: "email_1" } });
    // Give anything sent in the background the chance to show up.
    await Bun.sleep(50);
    expect(hosts).toEqual(["api.resend.com", "api.resend.com"]);
  });

  test("a lasting failure stops after the retries and says what the provider answered", async () => {
    provider(...Array.from({ length: 10 }, () => 429));
    const failure = await send().then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(failure).toMatchObject({ why: expect.stringContaining("429") });
    expect(hosts).toHaveLength(EMAIL_SEND_RETRIES + 1);
  });
});
