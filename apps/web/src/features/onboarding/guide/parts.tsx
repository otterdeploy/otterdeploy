/**
 * The guide's small vocabulary: one way to show a tooltip hint, a status line,
 * a status pill, a findings table and an accept/reject cell, so every page
 * reads the same.
 */
import type { ComponentProps, ReactNode } from "react";

import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Spinner } from "@/shared/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";

type IconType = ComponentProps<typeof HugeiconsIcon>["icon"];

export function Hint({ text, className }: { text: string; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={text}
            className={cn(
              "inline-flex shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              className,
            )}
          />
        }
      >
        <HugeiconsIcon icon={InformationCircleIcon} strokeWidth={1.8} className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/** One line of what the guide says about the current page. */
export function Said({
  tone,
  children,
}: {
  tone: "ok" | "warn" | "info" | "busy";
  children: ReactNode;
}) {
  const icon: Record<Exclude<typeof tone, "busy">, IconType> = {
    ok: CheckmarkCircle02Icon,
    warn: Alert02Icon,
    info: InformationCircleIcon,
  };
  return (
    <p className="flex gap-2 text-sm leading-relaxed text-muted-foreground" role="status">
      {tone === "busy" ? (
        <Spinner className="mt-0.5 size-4 shrink-0" />
      ) : (
        <HugeiconsIcon
          icon={icon[tone]}
          strokeWidth={1.8}
          className={cn(
            "mt-0.5 size-4 shrink-0",
            tone === "ok" && "text-success",
            tone === "warn" && "text-warning",
          )}
        />
      )}
      <span>{children}</span>
    </p>
  );
}

export function Pill({
  tone = "neutral",
  busy,
  children,
}: {
  tone?: "neutral" | "ok" | "warn";
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1 rounded-full px-2 text-xs font-medium whitespace-nowrap",
        tone === "neutral" && "bg-muted text-muted-foreground ring-1 ring-border ring-inset",
        tone === "ok" && "bg-success/10 text-success",
        tone === "warn" && "bg-warning/12 text-warning",
      )}
    >
      {busy ? <Spinner className="size-3" /> : null}
      {children}
    </span>
  );
}

export function Skel({ width }: { width: string }) {
  return <span className="block h-2 rounded-full bg-foreground/7" style={{ width }} />;
}

/** A findings table: a titled header, column heads, rows. */
export function PaneTable({
  title,
  sub,
  aside,
  columns,
  children,
}: {
  title?: ReactNode;
  sub?: ReactNode;
  aside?: ReactNode;
  /** `mobile: false` drops a secondary column on narrow screens. */
  columns: { label: string; className?: string; mobile?: boolean }[];
  children: ReactNode;
}) {
  return (
    <div className="overflow-hidden rounded-[10px] ring-1 ring-border">
      {title ? (
        <div className="flex min-h-11 items-center gap-2 border-b border-border bg-foreground/[0.025] py-1.5 pr-2 pl-3.5 text-sm">
          <span className="font-semibold">{title}</span>
          {sub ? <span className="text-[12.5px] text-muted-foreground">{sub}</span> : null}
          <span className="flex-1" />
          {aside}
        </div>
      ) : null}
      <table className="w-full table-fixed border-collapse text-[13px]">
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.label}
                className={cn(
                  "border-b border-border px-3.5 py-2.5 text-left font-mono text-[10.5px] font-medium tracking-[0.06em] text-muted-foreground uppercase",
                  c.mobile === false && "max-sm:hidden",
                  c.className,
                )}
              >
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr:last-child>td]:border-b-0">{children}</tbody>
      </table>
    </div>
  );
}

export const cell = "border-b border-border px-3.5 py-2.5 align-middle leading-snug";
export const questionCell = cn(cell, "text-muted-foreground");
export const answerCell = cn(cell, "font-medium");
export const sourceCell = cn(
  cell,
  "truncate font-mono text-xs whitespace-nowrap text-muted-foreground max-sm:hidden",
);

/** The accept / not-right column: two 26px buttons and their gap, unclipped. */
export const actionHead = "w-[92px]";
export const actionCell = cn(cell, "text-right whitespace-nowrap");

export function GroupRow({
  label,
  count,
  aside,
  span,
}: {
  label: string;
  count: number;
  aside?: ReactNode;
  span: number;
}) {
  return (
    <tr>
      <td
        colSpan={span}
        className={cn(cell, "bg-foreground/[0.025] py-2 font-medium whitespace-nowrap")}
      >
        <span className="flex items-center gap-1">
          {label}
          <span className="font-normal text-muted-foreground">{count}</span>
          <span className="flex-1" />
          {aside ? <span className="font-normal text-muted-foreground">{aside}</span> : null}
        </span>
      </td>
    </tr>
  );
}

export { DecisionCell, EditBox } from "./decision";
