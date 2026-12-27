import { describe, expect, it } from "vite-plus/test";

import { addToIso, formatInterval, isoToLocalInput, isPast, localInputToIso } from "../format";
import { slugify } from "../status-page-dialog";

describe("local time round trip", () => {
  it("returns the wall-clock string it was given, in the viewer's zone", () => {
    for (const local of ["2026-11-01T10:00", "2026-03-29T01:30", "2026-12-31T23:59"]) {
      const iso = localInputToIso(local);
      expect(iso).not.toBeNull();
      expect(isoToLocalInput(iso ?? "")).toBe(local);
    }
  });

  it("is null for an empty field and empty for a value that is not an instant", () => {
    expect(localInputToIso("")).toBeNull();
    expect(localInputToIso("   ")).toBeNull();
    expect(isoToLocalInput("not a time")).toBe("");
  });
});

describe("instants", () => {
  it("adds a duration to an ISO instant without a Date", () => {
    expect(addToIso("2026-11-01T10:00:00Z", { hours: 1 })).toBe("2026-11-01T11:00:00Z");
  });

  it("knows what is past", () => {
    expect(isPast("2001-01-01T00:00:00Z")).toBe(true);
    expect(isPast("2999-01-01T00:00:00Z")).toBe(false);
  });
});

describe("formatInterval", () => {
  it.each([
    [30, "30s"],
    [60, "1m"],
    [90, "90s"],
    [300, "5m"],
    [3600, "1h"],
    [86_400, "24h"],
  ])("%i seconds reads %s", (seconds, text) => {
    expect(formatInterval(seconds)).toBe(text);
  });
});

describe("slugify", () => {
  it("makes a URL segment from a page name", () => {
    expect(slugify("Acme Status")).toBe("acme-status");
    expect(slugify("  Hello,   World!  ")).toBe("hello-world");
    expect(slugify("---")).toBe("");
    expect(slugify("a".repeat(100))).toHaveLength(63);
  });
});
