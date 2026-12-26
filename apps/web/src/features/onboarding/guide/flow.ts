/** The guide's pages, phases and the sections of the "being built" list. */
import type { GuideState } from "./state";

export const PAGES = [
  "workspace",
  "repos",
  "domain",
  "reading",
  "services",
  "env",
  "project",
  "team",
  "summary",
] as const;
export type Page = (typeof PAGES)[number];
export const isPage = (value: unknown): value is Page => PAGES.some((page) => page === value);

export const PHASES = ["workspace", "sources", "review", "launch"] as const;
export type Phase = (typeof PHASES)[number];

export const PAGE_PHASE: Record<Page, Phase> = {
  workspace: "workspace",
  repos: "sources",
  domain: "sources",
  reading: "sources",
  services: "review",
  env: "review",
  project: "review",
  team: "launch",
  summary: "launch",
};

/** The right-hand list of what is being built, grouped like the guide's
 *  Sources / Read / Proposal / Finish. Each item is owned by one page. */
export const SECTIONS = [
  { id: "sources", items: ["server", "repos", "domain"] },
  { id: "read", items: ["services", "env"] },
  { id: "proposal", items: ["project"] },
  { id: "finish", items: ["team", "launch"] },
] as const;
export type SectionItem = (typeof SECTIONS)[number]["items"][number];

export const ITEM_PAGE: Record<SectionItem, Page> = {
  server: "workspace",
  repos: "repos",
  domain: "domain",
  services: "services",
  env: "env",
  project: "project",
  team: "team",
  launch: "summary",
};

const PAGE_ITEM: Record<Page, SectionItem> = {
  workspace: "server",
  repos: "repos",
  domain: "domain",
  reading: "repos",
  services: "services",
  env: "env",
  project: "project",
  team: "team",
  summary: "launch",
};
export const itemOf = (page: Page): SectionItem => PAGE_ITEM[page];

export function nextPage(page: Page, state: GuideState): Page {
  // With nothing to read there is nothing to review: straight to the team.
  if (page === "domain" && state.repoIds.length === 0) return "team";
  const at = PAGES.indexOf(page);
  return PAGES[Math.min(at + 1, PAGES.length - 1)] ?? page;
}

export function previousPage(page: Page, state: GuideState): Page | null {
  if (page === "team" && state.repoIds.length === 0) return "domain";
  const at = PAGES.indexOf(page);
  const prev = PAGES[at - 1];
  if (!prev || prev === "workspace") return null;
  // "Reading" is a waiting room, never a page to go back to.
  return prev === "reading" ? (PAGES[at - 2] ?? null) : prev;
}
