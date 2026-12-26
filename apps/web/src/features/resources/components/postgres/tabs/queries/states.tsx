/**
 * The Queries tab's non-data states: the session being opened (or having
 * failed, with the runtime's own reason), loading, and a read that failed.
 */
import { Alert02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Button } from "@/shared/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/shared/components/ui/empty";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { Spinner } from "@/shared/components/ui/spinner";

export function SessionState({
  phase,
  reason,
  retry,
  name,
}: {
  phase: "connecting" | "error";
  reason: string | null;
  retry: () => void;
  name: string;
}) {
  return (
    <Empty className="py-16">
      <EmptyHeader>
        {phase === "connecting" ? (
          <Spinner className="size-6 text-muted-foreground" />
        ) : (
          <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.5} className="size-8 text-destructive" />
        )}
        <EmptyTitle>
          {phase === "connecting" ? `Connecting to ${name}…` : `Could not connect to ${name}`}
        </EmptyTitle>
        <EmptyDescription className="max-w-md">
          {phase === "connecting"
            ? "Opening a session and proving the path with one round trip."
            : reason}
        </EmptyDescription>
      </EmptyHeader>
      {phase === "error" ? (
        <Button size="sm" onClick={retry}>
          Try again
        </Button>
      ) : null}
    </Empty>
  );
}

export function LoadingState() {
  return (
    <div className="flex flex-col gap-2">
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-2/3" />
    </div>
  );
}

export function ErrorState({ message }: { message: string }) {
  return (
    <Empty className="py-10">
      <EmptyHeader>
        <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.5} className="size-6 text-destructive" />
        <EmptyTitle>Could not read the database’s statistics</EmptyTitle>
        <EmptyDescription className="max-w-md">{message}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

/** Loading / error / data, for one view's query. */
export function QueryState<T>({
  data,
  isError,
  error,
  errorText,
  children,
}: {
  data: T | undefined;
  isError: boolean;
  error: unknown;
  errorText: (error: unknown) => string;
  children: (data: T) => React.ReactNode;
}) {
  if (data !== undefined) return <>{children(data)}</>;
  if (isError) return <ErrorState message={errorText(error)} />;
  return <LoadingState />;
}
