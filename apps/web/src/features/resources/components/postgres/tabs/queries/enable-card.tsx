/**
 * The state before statistics exist. Two cases, told apart honestly:
 *   - the running server was started without the preload: one restart;
 *   - the server has it but the extension was never created: no restart.
 * Activity and Health work either way (pg_stat_activity and the table /
 * index catalogs need no extension), so the card says so instead of blanking
 * the whole tab.
 */
import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@otterdeploy/api/routers/index";

import { Button } from "@/shared/components/ui/button";

import { useEnablePerformance } from "./use-performance";

type Status = InferRouterOutputs<AppRouter>["database"]["performance"]["status"];

export function EnableCard({ resourceId, status }: { resourceId: string; status: Status }) {
  const enable = useEnablePerformance();
  const needsRestart = !status.preloaded;
  return (
    <section className="flex flex-wrap items-center justify-between gap-4 rounded-lg bg-card p-4 ring-1 ring-foreground/10">
      <div className="flex max-w-2xl min-w-0 flex-col gap-1">
        <h3 className="text-sm font-medium">Query statistics are off for this database</h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {needsRestart
            ? "The server was started before pg_stat_statements was preloaded. Enabling creates the extension and restarts the database once (~5 s of dropped connections, the same as an env change); statistics start from the restart."
            : "The server preloads pg_stat_statements already; enabling only creates the extension, with no restart."}{" "}
          Activity and Health work without it.
        </p>
      </div>
      <Button
        size="sm"
        disabled={enable.isPending}
        onClick={() => enable.mutate({ resourceId, restart: needsRestart })}
      >
        {enable.isPending ? "Enabling…" : needsRestart ? "Enable and restart" : "Enable"}
      </Button>
    </section>
  );
}
