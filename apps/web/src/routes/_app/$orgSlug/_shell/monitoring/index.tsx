/**
 * Org-level Monitoring: checks, status pages, incidents and maintenance
 * windows as four tabs of one destination (the monitoring plan/
 * MONITORING.md). Configuration only until the otterd probe runtime ships;
 * the places results will appear say "Coming soon" instead.
 *
 * The open tab lives in the URL (`?tab=`), so a tab is a link.
 */
import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod";

import { ChecksTab } from "@/features/monitoring/checks-tab";
import {
  checksCollection,
  incidentsCollection,
  maintenanceCollection,
  statusPagesCollection,
} from "@/features/monitoring/data/monitoring";
import { IncidentsTab } from "@/features/monitoring/incidents-tab";
import { MaintenanceTab } from "@/features/monitoring/maintenance-tab";
import { StatusPagesTab } from "@/features/monitoring/status-pages-tab";
import { Page, PageHeader } from "@/shared/components/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/shared/components/ui/tabs";

const TABS = ["checks", "status-pages", "incidents", "maintenance"] as const;
type MonitoringTab = (typeof TABS)[number];

function isTab(value: string): value is MonitoringTab {
  return TABS.some((tab) => tab === value);
}

export const Route = createFileRoute("/_app/$orgSlug/_shell/monitoring/")({
  staticData: { crumb: "Monitoring" },
  validateSearch: z.object({ tab: z.enum(TABS).catch("checks") }),
  component: RouteComponent,
  // Warm the collections on hover (intent-preload). Best-effort.
  loader: () => {
    void checksCollection.preload();
    void statusPagesCollection.preload();
    void incidentsCollection.preload();
    void maintenanceCollection.preload();
  },
});

function RouteComponent() {
  const { tab } = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <Page>
      <PageHeader title="Monitoring" />
      <Tabs
        value={tab}
        onValueChange={(value) => {
          if (isTab(value)) void navigate({ search: { tab: value }, replace: true });
        }}
        className="gap-4"
      >
        <TabsList variant="line" className="h-auto bg-transparent p-0">
          <TabsTrigger value="checks" className="px-3 py-2">
            Checks
          </TabsTrigger>
          <TabsTrigger value="status-pages" className="px-3 py-2">
            Status pages
          </TabsTrigger>
          <TabsTrigger value="incidents" className="px-3 py-2">
            Incidents
          </TabsTrigger>
          <TabsTrigger value="maintenance" className="px-3 py-2">
            Maintenance
          </TabsTrigger>
        </TabsList>
        <TabsContent value="checks">
          <ChecksTab />
        </TabsContent>
        <TabsContent value="status-pages">
          <StatusPagesTab />
        </TabsContent>
        <TabsContent value="incidents">
          <IncidentsTab />
        </TabsContent>
        <TabsContent value="maintenance">
          <MaintenanceTab />
        </TabsContent>
      </Tabs>
    </Page>
  );
}
