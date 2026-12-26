/**
 * The card lists a host the moment it is submitted, rather than once the
 * server has answered.
 */
import { renderToStaticMarkup } from "react-dom/server";

import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it, vi } from "vite-plus/test";

import { i18nOptions } from "../../../../../../../../../packages/i18n/src/config";

vi.mock("@/shared/server/orpc", () => ({ orpc: {}, queryClient: {} }));
vi.mock("@/features/projects/data/proxy-routes", () => ({ proxyRoutesCollection: {} }));

const { PendingDomainRow } = await import("./networking-card");

describe("PendingDomainRow", () => {
  it("shows the host being added, marked busy", async () => {
    const i18n = createInstance();
    await i18n.init({ ...i18nOptions, lng: "en", initAsync: false });
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <PendingDomainRow domain="app.example.com" />
      </I18nextProvider>,
    );
    expect(html).toContain("app.example.com");
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Adding");
  });
});
