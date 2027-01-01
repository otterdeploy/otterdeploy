import { Temporal } from "@otterdeploy/shared/temporal";
import { describe, expect, it } from "vite-plus/test";

import { tokenExpiry } from "./token-expiry";

describe("tokenExpiry", () => {
  const today = Temporal.PlainDate.from("2027-03-10");
  const tone = (expiresOn: string) => tokenExpiry(expiresOn, today)?.tone;

  it("warns two weeks ahead, and says when a token is over", () => {
    expect(tone("2028-03-10")).toBe("later");
    expect(tone("2027-03-25")).toBe("later");
    expect(tone("2027-03-24")).toBe("soon");
    expect(tone("2027-03-11")).toBe("soon");
    expect(tone("2027-03-10")).toBe("expired");
    expect(tone("2026-12-31")).toBe("expired");
  });

  it("says nothing about a token without an end", () => {
    expect(tokenExpiry(null, today)).toBeNull();
  });
});
