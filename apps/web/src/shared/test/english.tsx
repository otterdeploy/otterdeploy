/**
 * Render against the REAL English bundle, for tests: a renamed or missing key
 * then fails the assertion instead of rendering its own name.
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";

import { i18nOptions } from "../../../../../packages/i18n/src/config";

/** Resources are inline and `initAsync` is off, so this is ready at once. */
export const english = createInstance();
void english.init({ ...i18nOptions, lng: "en", initAsync: false });

export function renderEnglish(node: ReactNode): string {
  return renderToStaticMarkup(<I18nextProvider i18n={english}>{node}</I18nextProvider>);
}
