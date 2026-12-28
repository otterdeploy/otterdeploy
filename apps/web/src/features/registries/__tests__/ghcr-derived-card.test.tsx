/**
 * The GitHub App's ghcr.io card: when it is drawn, and that it never claims a
 * login works that was not seen to work.
 */

import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vite-plus/test";

import {
  GhcrDerivedCard,
  type GhcrCapabilityView,
  shouldShowDerivedGhcr,
} from "../ghcr-derived-card";

const proven: GhcrCapabilityView = {
  available: true,
  reason: "ok",
  testedImage: "ghcr.io/acme/web:1",
  accountLogin: "acme",
  storedCredentialExists: false,
};

describe("shouldShowDerivedGhcr", () => {
  it("shows it for an installed App, whatever ghcr.io thinks of its login", () => {
    for (const reason of [
      "ok",
      "unproven",
      "not-readable",
      "missing-packages-permission",
    ] as const) {
      expect(shouldShowDerivedGhcr({ ...proven, available: reason === "ok", reason })).toBe(true);
    }
  });

  // The server prefers the stored row, so the UI must not claim otherwise.
  it("yields to a stored ghcr.io credential", () => {
    expect(shouldShowDerivedGhcr({ ...proven, storedCredentialExists: true })).toBe(false);
  });

  it("stays hidden without a usable installation, and while loading", () => {
    for (const reason of ["no-app", "no-installation"] as const) {
      expect(shouldShowDerivedGhcr({ ...proven, available: false, reason })).toBe(false);
    }
    expect(shouldShowDerivedGhcr(undefined)).toBe(false);
  });
});

describe("GhcrDerivedCard", () => {
  const drawn = (capability: GhcrCapabilityView) =>
    renderToStaticMarkup(<GhcrDerivedCard capability={capability} onAddToken={() => undefined} />);

  it("asks for a token when the App was refused an image, or never tried", () => {
    const refused = { ...proven, available: false, reason: "not-readable" as const };
    expect(drawn(refused)).toContain("<button");
    const untried = { ...refused, reason: "unproven" as const, testedImage: null };
    expect(drawn(untried)).toContain("<button");
  });

  it("asks for nothing once the login was seen to work", () => {
    expect(drawn(proven)).not.toContain("<button");
  });
});
