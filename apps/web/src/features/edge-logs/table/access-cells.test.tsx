/**
 * The Edge page read `SECRET-FILE /.env 200` as a leaked secret
 * when the 200 was the single-page app's index page. The tag stays (somebody
 * did probe for `/.env`) but the row says what actually came back.
 */
import { describe, expect, it } from "vite-plus/test";

import { renderEnglish } from "@/shared/test/english";

import { ProbedPath, readProbe } from "./access-cells";

const probe = { path: "/.env", status: 200, resBytes: 781 };

function render(row: Parameters<typeof readProbe>[0]): string {
  const reading = readProbe(row);
  if (!reading) throw new Error(`${row.path} is not a probe path`);
  return renderEnglish(<ProbedPath probe={reading}>{row.path}</ProbedPath>);
}

describe("a probed path", () => {
  it("says the file was not served when the answer was the index page", () => {
    const html = render({ ...probe, spaFallback: true });
    expect(html).toContain("secret-file");
    expect(html).toContain("index page, not served");
    expect(html).toContain("781 B, the same response as /");
    expect(html).not.toContain("destructive");
  });

  it("keeps the alarm for a probe that got something else", () => {
    const html = render({ ...probe, resBytes: 120, spaFallback: false });
    expect(html).toContain("destructive");
    expect(html).toContain("Response 200, 120 B");
    expect(html).not.toContain("not served");
  });

  it("is silent about ordinary traffic", () => {
    expect(readProbe({ ...probe, path: "/about", spaFallback: false })).toBeNull();
  });
});
