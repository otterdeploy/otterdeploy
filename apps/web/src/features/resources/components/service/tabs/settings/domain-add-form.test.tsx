/**
 * Adding a custom domain. The add writes the route before it answers, so a
 * re-check in that window used to read the operator's own host as "Already in
 * use".
 */
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { i18nOptions } from "../../../../../../../../../packages/i18n/src/config";

vi.mock("@/shared/server/orpc", () => ({ orpc: {}, queryClient: {} }));

const { Availability } = await import("./domain-add-form");

const i18n = createInstance();

beforeAll(async () => {
  await i18n.init({ ...i18nOptions, lng: "en", initAsync: false });
});

function render(props: ComponentProps<typeof Availability>): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Availability {...props} />
    </I18nextProvider>,
  );
}

const taken = { available: false, reason: "taken" } as const;

describe("Availability", () => {
  it("says the add is running, not that the host is taken, while it is in flight", () => {
    const html = render({ adding: true, checking: false, verdict: taken, onThisService: false });
    expect(html).toContain("Adding");
    expect(html).not.toContain("Already in use");
  });

  it("names a host this service already answers on as its own", () => {
    const html = render({ adding: false, checking: false, verdict: taken, onThisService: true });
    expect(html).toContain("Already on this service");
    expect(html).not.toContain("Already in use");
  });

  it("still calls a host someone else holds taken", () => {
    const html = render({ adding: false, checking: false, verdict: taken, onThisService: false });
    expect(html).toContain("Already in use");
  });
});
