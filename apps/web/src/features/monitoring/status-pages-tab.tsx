/** The status pages list: name, address, visibility, published or draft. */
import { useState } from "react";

import { useLiveQuery } from "@tanstack/react-db";
import { Link, useParams } from "@tanstack/react-router";

import { type StatusPageRow, statusPagesCollection } from "./data/monitoring";
import { listColumn, MonitoringGrid } from "./monitoring-grid";
import { PublishedBadge } from "./published-badge";
import { StatusPageDialog } from "./status-page-dialog";
import { TabShell } from "./tab-shell";

export function StatusPagesTab() {
  const { orgSlug } = useParams({ from: "/_app/$orgSlug" });
  const { data: pages, isLoading } = useLiveQuery((q) =>
    q.from({ p: statusPagesCollection }).orderBy(({ p }) => p.createdAt, "asc"),
  );
  const [createOpen, setCreateOpen] = useState(false);

  const columns = [
    listColumn<StatusPageRow>({
      id: "name",
      label: "Name",
      size: 220,
      cell: (page) => (
        <Link
          to="/$orgSlug/monitoring/status-pages/$pageId"
          params={{ orgSlug, pageId: page.id }}
          className="truncate text-sm font-medium underline-offset-4 hover:underline"
        >
          {page.name}
        </Link>
      ),
    }),
    listColumn<StatusPageRow>({
      id: "address",
      label: "Address",
      size: 320,
      cell: (page) => (
        <span className="truncate font-mono text-xs text-muted-foreground">
          /status/{orgSlug}/{page.slug}
        </span>
      ),
    }),
    listColumn<StatusPageRow>({
      id: "components",
      label: "Components",
      size: 180,
      cell: (page) => (
        <span className="truncate text-sm text-muted-foreground">
          {page.componentCount}
          {page.domainCount > 0
            ? ` · ${page.domainCount} domain${page.domainCount === 1 ? "" : "s"}`
            : ""}
        </span>
      ),
    }),
    listColumn<StatusPageRow>({
      id: "visibility",
      label: "Visibility",
      size: 100,
      cell: (page) => (
        <span className="truncate text-sm text-muted-foreground capitalize">{page.visibility}</span>
      ),
    }),
    listColumn<StatusPageRow>({
      id: "state",
      label: "State",
      size: 112,
      cell: (page) => <PublishedBadge published={page.publishedAt !== null} />,
    }),
  ];

  return (
    <TabShell
      actionLabel="New status page"
      onAction={() => setCreateOpen(true)}
      loading={isLoading}
      isEmpty={pages.length === 0}
      emptyTitle="No status pages"
      dialogs={<StatusPageDialog open={createOpen} onOpenChange={setCreateOpen} />}
    >
      <MonitoringGrid data={pages} columns={columns} />
    </TabShell>
  );
}
