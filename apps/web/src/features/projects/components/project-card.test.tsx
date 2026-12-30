import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it, vi } from "vite-plus/test";

import { ProjectCard } from "./project-card";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
}));

function cardText(runningServiceCount: number | null) {
  const project = {
    id: "prj_shop",
    name: "Shop",
    slug: "shop",
    serviceCount: 3,
    runningServiceCount,
    databaseCount: 1,
    routeCount: 0,
  };
  return renderToStaticMarkup(<ProjectCard project={project} orgSlug="team" />).replace(
    /<[^>]+>/g,
    "",
  );
}

describe("project card counters", () => {
  it("shows service progress and identifies the managed resources counted", () => {
    const card = cardText(2);
    expect(card).toContain("2/3 services");
    expect(card).toContain("1 managed database");
    expect(card).toContain("0 public proxy routes");
  });

  it("only shows a zero numerator when the runtime reports zero", () => {
    expect(cardText(0)).toContain("0/3 services");
    const unknown = cardText(null);
    expect(unknown).toContain("3 services");
    expect(unknown).not.toContain("/3 services");
  });
});
