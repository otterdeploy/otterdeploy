/** A check's state as a dot and a word: never colour alone. */
import { CHECK_STATE_LABEL, type CheckState } from "@otterdeploy/shared/monitoring";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { timeAgo } from "@/shared/lib/time";
import { cn } from "@/shared/lib/utils";

import type { CheckRow } from "./data/monitoring";

import { formatInterval } from "./format";

const DOT: Record<CheckState, string> = {
  up: "bg-success",
  degraded: "bg-warning",
  down: "bg-destructive",
  unknown: "bg-muted-foreground/40",
};

export function StateLabel({
  state,
  label = CHECK_STATE_LABEL[state],
}: {
  state: CheckState;
  label?: string;
}) {
  return (
    <span className="inline-flex items-center gap-2 text-sm whitespace-nowrap">
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", DOT[state])} />
      {label}
    </span>
  );
}

/** The state in a list, with why and since when on hover. */
export function CheckStateCell({ check }: { check: CheckRow }) {
  if (!check.enabled) return <StateLabel state="unknown" label="Paused" />;
  if (!check.status) return <StateLabel state="unknown" label="Waiting" />;
  const { state, message, since, checkedAt } = check.status;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<button type="button" className="flex cursor-default items-center" />}
      >
        <StateLabel state={state} />
      </TooltipTrigger>
      <TooltipContent>
        <div className="flex flex-col gap-0.5">
          {message ? <span>{message}</span> : null}
          <span>
            Checked {timeAgo(checkedAt)}, every {formatInterval(check.intervalSeconds)}. Changed{" "}
            {timeAgo(since)}.
          </span>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}
