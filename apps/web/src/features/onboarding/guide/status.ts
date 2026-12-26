/** Each item's mark in the "being built" list. */
import type { GuideState } from "./state";

import { ITEM_PAGE, PAGES, SECTIONS, itemOf, type Page, type SectionItem } from "./flow";

export type ItemStatus =
  | { kind: "current"; open: number; ready?: boolean; reading?: boolean }
  | { kind: "done"; open: number; later?: boolean }
  | { kind: "pending"; reading: boolean }
  | { kind: "locked" };

export interface StatusContext {
  page: Page;
  state: GuideState;
  reading: boolean;
  openServices: number;
  openEnv: number;
  laterEnv: number;
  hasDomain: boolean;
}

function currentStatus(item: SectionItem, ctx: StatusContext): ItemStatus {
  if (item === "services") return { kind: "current", open: ctx.openServices };
  if (item === "env") return { kind: "current", open: ctx.openEnv };
  if (item === "repos" && ctx.page === "reading")
    return { kind: "current", open: 0, reading: ctx.reading };
  if (item === "launch") return { kind: "current", open: 0, ready: true };
  return { kind: "current", open: 0 };
}

const REVIEW_ITEMS: readonly SectionItem[] = ["services", "env", "project"];

function doneStatus(item: SectionItem, ctx: StatusContext): ItemStatus {
  // Nothing was read: the review sections were skipped, not completed.
  if (ctx.state.repoIds.length === 0 && REVIEW_ITEMS.includes(item))
    return { kind: "done", open: 0, later: true };
  if (item === "env") return { kind: "done", open: ctx.laterEnv };
  if (item === "domain" && !ctx.hasDomain) return { kind: "done", open: 0, later: true };
  return { kind: "done", open: 0 };
}

export function itemStatus(item: SectionItem, ctx: StatusContext): ItemStatus {
  const at = PAGES.indexOf(ctx.page);
  if (itemOf(ctx.page) === item) return currentStatus(item, ctx);
  const visited =
    PAGES.indexOf(ITEM_PAGE[item]) < at || (item === "repos" && ctx.page !== "repos" && at > 1);
  if (visited) return doneStatus(item, ctx);
  const section = SECTIONS.find((s) => s.items.some((i) => i === item))?.id;
  if (section === "sources") return { kind: "pending", reading: false };
  if (section === "read" && at >= PAGES.indexOf("reading"))
    return { kind: "pending", reading: ctx.reading };
  return { kind: "locked" };
}
