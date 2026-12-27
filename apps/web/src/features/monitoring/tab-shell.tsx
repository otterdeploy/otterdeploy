/**
 * What the four Monitoring tabs share: the action row (the tab's one "add"
 * button, and anything that belongs beside it), the loading skeleton, and the
 * empty state. The list itself is the caller's.
 */
import { PlusSignIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Button } from "@/shared/components/ui/button";
import { Empty, EmptyHeader, EmptyTitle } from "@/shared/components/ui/empty";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { cn } from "@/shared/lib/utils";

export function TabShell({
  actionLabel,
  onAction,
  leading,
  loading,
  emptyTitle,
  isEmpty,
  dialogs,
  children,
}: {
  actionLabel: string;
  onAction: () => void;
  /** Sits opposite the button, such as a "Coming soon" label. */
  leading?: React.ReactNode;
  loading: boolean;
  emptyTitle: string;
  isEmpty: boolean;
  /** Rendered whether or not there are rows: the first row is made from here. */
  dialogs: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className={cn("flex items-center gap-3", leading ? "justify-between" : "justify-end")}>
        {leading}
        <Button size="sm" onClick={onAction}>
          <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} />
          {actionLabel}
        </Button>
      </div>
      {loading ? (
        <Skeleton className="h-32 w-full" />
      ) : isEmpty ? (
        <Empty className="border-dashed">
          <EmptyHeader>
            <EmptyTitle>{emptyTitle}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        children
      )}
      {dialogs}
    </div>
  );
}

/** The hairline frame every Monitoring list sits in. */
export function ListFrame({ children }: { children: React.ReactNode }) {
  return <div className="overflow-hidden rounded-lg ring-1 ring-foreground/10">{children}</div>;
}
