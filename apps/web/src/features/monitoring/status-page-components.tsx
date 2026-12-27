/**
 * The components of one status page: the rows the public reads, in order.
 * Each may be bound to a check, whose state and uptime the page then shows.
 */
import { useState } from "react";

import { ArrowDown01Icon, ArrowUp01Icon, PlusSignIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useLiveQuery } from "@tanstack/react-db";

import { Button } from "@/shared/components/ui/button";
import { orpc } from "@/shared/server/orpc";

import type { StatusPageDetail } from "./status-page-editor";

import { CheckStateCell } from "./check-state";
import { type Component, ComponentDialog } from "./component-dialog";
import { type CheckRow, checksCollection, invalidateStatusPages } from "./data/monitoring";
import { report } from "./persist";
import { RowActions } from "./row-actions";

function BoundCheck({ check }: { check: CheckRow | undefined }) {
  if (!check) return <span className="text-xs text-muted-foreground">No check</span>;
  return (
    <>
      <span className="text-xs text-muted-foreground">{check.name}</span>
      <CheckStateCell check={check} />
    </>
  );
}

export function ComponentsSection({ page }: { page: StatusPageDetail }) {
  const { data: checks } = useLiveQuery((q) =>
    q.from({ c: checksCollection }).orderBy(({ c }) => c.createdAt, "asc"),
  );
  const checkById = new Map(checks.map((c) => [c.id, c]));
  const [dialog, setDialog] = useState<{ open: boolean; existing: Component | null }>({
    open: false,
    existing: null,
  });

  const move = (component: Component, position: number) =>
    report(
      orpc.monitoring.statusPages.components.update
        .call({ id: component.id, version: component.version, position })
        .then(() => invalidateStatusPages()),
      { failure: "Could not reorder the components." },
    );

  const remove = (component: Component) =>
    report(
      orpc.monitoring.statusPages.components.delete
        .call({ id: component.id, version: component.version })
        .then(() => invalidateStatusPages()),
      { success: `Removed ${component.name}`, failure: "Could not remove the component." },
    );

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">Components</h2>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setDialog({ open: true, existing: null })}
        >
          <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} />
          Add component
        </Button>
      </div>
      {page.components.length === 0 ? (
        <p className="ring-dashed rounded-lg px-4 py-6 text-center text-sm text-muted-foreground ring-1 ring-foreground/10">
          No components.
        </p>
      ) : (
        <ol className="divide-y divide-border/60 overflow-hidden rounded-lg ring-1 ring-foreground/10">
          {page.components.map((component, index) => (
            <li key={component.id} className="flex items-center gap-3 px-3 py-2">
              <div className="flex flex-col">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Move ${component.name} up`}
                  disabled={index === 0}
                  onClick={() => void move(component, index - 1)}
                >
                  <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={2} className="size-3" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Move ${component.name} down`}
                  disabled={index === page.components.length - 1}
                  onClick={() => void move(component, index + 1)}
                >
                  <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={2} className="size-3" />
                </Button>
              </div>
              <span className="flex-1 text-sm font-medium">{component.name}</span>
              <BoundCheck
                check={component.checkId ? checkById.get(component.checkId) : undefined}
              />
              <RowActions
                label={component.name}
                onEdit={() => setDialog({ open: true, existing: component })}
                onRemove={() => void remove(component)}
                removeDescription="Removes the row from this page and unlinks it from any incident or maintenance window."
              />
            </li>
          ))}
        </ol>
      )}
      <ComponentDialog
        key={dialog.existing?.id ?? "new"}
        open={dialog.open}
        onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
        pageId={page.id}
        existing={dialog.existing}
        checks={checks.map((c) => ({ id: c.id, name: c.name }))}
      />
    </section>
  );
}
