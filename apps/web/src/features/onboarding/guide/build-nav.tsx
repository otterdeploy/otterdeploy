/** The right-hand list of what is being built, with each item's mark. */
import { CheckmarkCircle02Icon, SquareLock02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useTranslation } from "react-i18next";

import { Spinner } from "@/shared/components/ui/spinner";
import { cn } from "@/shared/lib/utils";

import { ITEM_PAGE, SECTIONS, itemStatus, type ItemStatus, type SectionItem } from "./model";
import { useGuide } from "./use-guide";

export const initialsOf = (text: string) =>
  text
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");

function StatusMark({ status }: { status: ItemStatus }) {
  const openBadge = (n: number) => (
    <span className="inline-flex h-[18px] items-center rounded-full bg-warning/14 px-1.5 text-[11px] font-medium text-warning">
      {n} open
    </span>
  );
  if (status.kind === "current") {
    if (status.reading) return <Spinner className="size-3.5" />;
    if (status.ready)
      return (
        <span className="inline-flex h-[18px] items-center rounded-full bg-muted px-1.5 text-[11px] font-medium ring-1 ring-border ring-inset">
          ready
        </span>
      );
    return status.open > 0 ? openBadge(status.open) : null;
  }
  if (status.kind === "done") {
    if (status.open > 0) return openBadge(status.open);
    if (status.later)
      return (
        <span className="inline-flex h-[18px] items-center rounded-full bg-muted px-1.5 text-[11px] font-medium text-muted-foreground ring-1 ring-border ring-inset">
          later
        </span>
      );
    return (
      <HugeiconsIcon
        icon={CheckmarkCircle02Icon}
        strokeWidth={1.8}
        className="size-3.5 text-success"
      />
    );
  }
  if (status.kind === "pending") {
    return status.reading ? (
      <Spinner className="size-3.5" />
    ) : (
      <span className="size-3 rounded-full outline-[1.5px] -outline-offset-[1.5px] outline-foreground/25 outline-dashed" />
    );
  }
  return <HugeiconsIcon icon={SquareLock02Icon} strokeWidth={1.8} className="size-3" />;
}

export function BuildNav() {
  const { t } = useTranslation();
  const { page, state, go, org, derived, reading, launched } = useGuide();
  const ctx = {
    page,
    state,
    reading,
    openServices: derived.openServices,
    openEnv: derived.openEnv,
    laterEnv: derived.laterEnv.length,
    hasDomain: Boolean(org && !state.domainSkipped),
  };
  const name = org?.name ?? "New workspace";
  const sub =
    state.readAt !== null
      ? `${state.repoIds.length} ${state.repoIds.length === 1 ? "repository" : "repositories"}`
      : org
        ? "being created"
        : "not created yet";
  return (
    <nav
      aria-label="Workspace being built"
      className="flex flex-col overflow-y-auto rounded-l-xl bg-foreground/[0.02] px-3 py-4 ring-1 ring-border max-lg:hidden"
    >
      <div className="flex items-center gap-2.5 px-1 pb-4">
        <span className="grid size-7 place-items-center rounded-lg bg-muted text-[11px] font-semibold ring-1 ring-border ring-inset">
          {initialsOf(name)}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[13.5px] font-medium">{name}</span>
          <span className="block text-[11.5px] text-muted-foreground">{sub}</span>
        </span>
      </div>
      {SECTIONS.map((section) => (
        <div key={section.id}>
          <div className="px-2 pt-3 pb-1.5 font-mono text-[10.5px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
            {t(`onboarding.sections.${section.id}`)}
          </div>
          {section.items.map((item: SectionItem) => {
            const status: ItemStatus = launched ? { kind: "done", open: 0 } : itemStatus(item, ctx);
            const label = t(`onboarding.items.${item}`);
            const canGo = status.kind === "done" && !launched && item !== "server";
            const className = cn(
              "flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left text-[13px]",
              status.kind === "current" && "bg-card font-medium ring-1 ring-border",
              status.kind === "pending" && "text-muted-foreground",
              status.kind === "locked" && "text-foreground/40",
              canGo && "hover:bg-muted",
            );
            const body = (
              <>
                {label}
                <span className="ml-auto inline-flex">
                  <StatusMark status={status} />
                </span>
              </>
            );
            return canGo ? (
              <button
                key={item}
                type="button"
                className={className}
                onClick={() => go(ITEM_PAGE[item])}
              >
                {body}
              </button>
            ) : (
              <div
                key={item}
                className={className}
                aria-current={status.kind === "current" ? "step" : undefined}
              >
                {body}
              </div>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
