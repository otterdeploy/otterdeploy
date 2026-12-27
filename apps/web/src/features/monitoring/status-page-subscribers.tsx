/**
 * Who asked to be told about this page. Admin/owner only: the section is not
 * rendered for anyone else (use-can-publish.ts) and the server refuses them
 * regardless. Delivery and double opt-in wait on the runtime; the one
 * "Coming soon" here says so.
 */
import { type StatusPageId } from "@otterdeploy/shared/id";
import { subscriberEmailSchema } from "@otterdeploy/shared/monitoring";
import { useQuery } from "@tanstack/react-query";

import { Skeleton } from "@/shared/components/ui/skeleton";
import { orpc, queryClient } from "@/shared/server/orpc";

import { ComingSoon } from "./coming-soon";
import { InlineAdd } from "./inline-add";
import { attempt, report } from "./persist";
import { RowActions } from "./row-actions";

export function SubscribersSection({ pageId }: { pageId: StatusPageId }) {
  const options = orpc.monitoring.statusPages.subscribers.list.queryOptions({
    input: { statusPageId: pageId },
  });
  const subscribers = useQuery(options);
  const refetch = () => queryClient.invalidateQueries({ queryKey: options.queryKey });

  const add = async (email: string) => {
    const added = await attempt(
      () => orpc.monitoring.statusPages.subscribers.add.call({ statusPageId: pageId, email }),
      "Could not add the subscriber.",
    );
    if (added.isOk()) void refetch();
    return added;
  };

  const remove = (subscriber: {
    id: Parameters<typeof orpc.monitoring.statusPages.subscribers.remove.call>[0]["id"];
    email: string;
  }) =>
    report(
      orpc.monitoring.statusPages.subscribers.remove.call({ id: subscriber.id }).then(refetch),
      { success: `Removed ${subscriber.email}`, failure: "Could not remove the subscriber." },
    );

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">Subscribers</h2>
        <ComingSoon label="Confirmation and email delivery" />
      </div>
      {subscribers.isPending ? (
        <Skeleton className="h-10 w-full" />
      ) : subscribers.isError ? (
        <p className="text-sm text-destructive">Subscribers could not be loaded.</p>
      ) : subscribers.data.length > 0 ? (
        <ul className="divide-y divide-border/60 overflow-hidden rounded-lg ring-1 ring-foreground/10">
          {subscribers.data.map((subscriber) => (
            <li key={subscriber.id} className="flex items-center gap-3 px-3 py-2">
              <span className="flex-1 font-mono text-sm">{subscriber.email}</span>
              <RowActions
                label={subscriber.email}
                onRemove={() => void remove(subscriber)}
                removeDescription="Removes the address from this page's subscriber list."
              />
            </li>
          ))}
        </ul>
      ) : null}
      <InlineAdd
        label="Email"
        placeholder="ops@example.com"
        valueSchema={subscriberEmailSchema}
        type="email"
        onAdd={add}
      />
    </section>
  );
}
