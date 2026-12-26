/** The accept / not-right cell and the box a correction is typed into. */
import type { ReactNode } from "react";

import {
  Alert02Icon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { cn } from "@/shared/lib/utils";

import type { Decision } from "./model";

const square =
  "inline-grid size-[26px] place-items-center rounded-md bg-card text-foreground ring-1 ring-border ring-inset transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/** Accept / not-right for an open row; the settled mark plus undo once decided. */
export function DecisionCell({
  decision,
  onAccept,
  onReject,
  onUndo,
  label,
}: {
  decision: Decision | undefined;
  onAccept?: () => void;
  onReject: () => void;
  onUndo: () => void;
  label: string;
}) {
  if (decision) {
    const later = decision === "later";
    return (
      <span className="inline-flex items-center gap-1">
        <span
          className={cn(
            "inline-grid size-[26px] place-items-center",
            later ? "text-warning" : "text-success",
          )}
          title={later ? "Open point" : decision === "fixed" ? "Corrected" : "Accepted"}
        >
          <HugeiconsIcon
            icon={later ? Alert02Icon : CheckmarkCircle02Icon}
            strokeWidth={1.8}
            className="size-4"
          />
        </span>
        <button
          type="button"
          className={cn(square, "bg-transparent text-muted-foreground ring-0")}
          aria-label={`Undo ${label}`}
          title="Undo"
          onClick={onUndo}
        >
          <HugeiconsIcon icon={ArrowTurnBackwardIcon} strokeWidth={1.8} className="size-3.5" />
        </button>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        className={square}
        aria-label={`${label}: not right`}
        title="Not right"
        onClick={onReject}
      >
        <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} className="size-3.5" />
      </button>
      {onAccept ? (
        <button
          type="button"
          className={square}
          aria-label={`Accept ${label}`}
          title="Accept"
          onClick={onAccept}
        >
          <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} className="size-3.5" />
        </button>
      ) : null}
    </span>
  );
}

/** The small box a correction or a secret is typed into, on the ask side. */
export function EditBox({
  title,
  note,
  children,
}: {
  title: ReactNode;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-[10px] bg-muted p-4 ring-1 ring-border ring-inset">
      <span className="text-sm font-medium">{title}</span>
      {note ? <span className="text-[12.5px] text-muted-foreground">{note}</span> : null}
      {children}
    </div>
  );
}
