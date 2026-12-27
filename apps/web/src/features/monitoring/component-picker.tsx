import { useLiveQuery } from "@tanstack/react-db";
/**
 * Pick the status-page components an incident or maintenance window affects.
 * Components are grouped by page; a checkbox per row. Components of every
 * page are offered because an incident can touch more than one page.
 */
import { useQueries } from "@tanstack/react-query";

import { Checkbox } from "@/shared/components/ui/checkbox";
import { Label } from "@/shared/components/ui/label";
import { orpc } from "@/shared/server/orpc";

import { statusPagesCollection } from "./data/monitoring";

export interface ComponentOption {
  id: string;
  name: string;
  pageName: string;
}

/** Every component in the organization, with its page's name. */
export function useComponentOptions(): { options: ComponentOption[]; loading: boolean } {
  const { data: pages, isLoading } = useLiveQuery((q) =>
    q.from({ p: statusPagesCollection }).orderBy(({ p }) => p.createdAt, "asc"),
  );
  const details = useQueries({
    queries: pages.map((page) =>
      orpc.monitoring.statusPages.get.queryOptions({ input: { id: page.id } }),
    ),
  });
  const options = details.flatMap((d) =>
    (d.data?.components ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      pageName: d.data?.name ?? "",
    })),
  );
  return { options, loading: isLoading || details.some((d) => d.isPending) };
}

export function ComponentPicker({
  value,
  onChange,
}: {
  value: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const { options, loading } = useComponentOptions();
  if (loading) return <p className="text-xs text-muted-foreground">Loading components…</p>;
  if (options.length === 0) {
    return <p className="text-xs text-muted-foreground">No components yet.</p>;
  }
  const byPage = new Map<string, ComponentOption[]>();
  for (const option of options) {
    const list = byPage.get(option.pageName) ?? [];
    list.push(option);
    byPage.set(option.pageName, list);
  }
  return (
    <div className="flex max-h-56 flex-col gap-3 overflow-y-auto rounded-lg p-3 ring-1 ring-foreground/10">
      {[...byPage.entries()].map(([pageName, list]) => (
        <div key={pageName} className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">{pageName}</span>
          {list.map((option) => {
            const id = `component-${option.id}`;
            const checked = value.includes(option.id);
            return (
              <div key={option.id} className="flex items-center gap-2">
                <Checkbox
                  id={id}
                  checked={checked}
                  onCheckedChange={(next) =>
                    onChange(
                      next === true ? [...value, option.id] : value.filter((v) => v !== option.id),
                    )
                  }
                />
                <Label htmlFor={id} className="font-normal">
                  {option.name}
                </Label>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** Component names for a list of ids; unknown ids are skipped. */
export function componentNames(ids: readonly string[], options: readonly ComponentOption[]) {
  const byId = new Map(options.map((o) => [o.id, o.name]));
  return ids.flatMap((id) => {
    const name = byId.get(id);
    return name === undefined ? [] : [name];
  });
}
