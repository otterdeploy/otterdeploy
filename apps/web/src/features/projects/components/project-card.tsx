import { ID_PREFIX, zSlug } from "@otterdeploy/shared/id";
import { Link } from "@tanstack/react-router";

import { MiniCanvasPreview } from "./mini-canvas-preview";

interface ProjectCardItem {
  id: string;
  name: string;
  slug: string;
  serviceCount?: number;
  runningServiceCount?: number | null;
  databaseCount?: number;
  routeCount?: number;
}

interface Props {
  orgSlug: string;
  project: ProjectCardItem;
}

export function ProjectCard({ orgSlug, project }: Props) {
  const services = project.serviceCount ?? 0;
  const running = project.runningServiceCount;
  const databases = project.databaseCount ?? 0;
  const routes = project.routeCount ?? 0;
  // Show "2/3" when we know the running count, else just the configured total.
  const serviceLabel = running == null ? String(services) : `${running}/${services}`;

  return (
    <Link
      to="/$orgSlug/projects/$projectSlug"
      params={{
        orgSlug,
        projectSlug: zSlug(ID_PREFIX.project).parse(project.slug),
      }}
      className="group flex flex-col gap-3 rounded-xl border bg-card p-4 transition-colors hover:border-foreground/20"
    >
      <div className="grid min-w-0 gap-0.5">
        <div className="truncate text-sm font-semibold">{project.name}</div>
        <div className="truncate text-xs text-muted-foreground">{project.slug}</div>
      </div>
      <div className="overflow-hidden rounded-md border bg-muted/30">
        <MiniCanvasPreview
          services={services}
          databases={databases}
          routes={routes}
          className="h-20 w-full"
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span
          title={
            running == null
              ? "Configured services. Live status is unavailable."
              : "Running services out of all configured services. Each Compose member counts once."
          }
        >
          <b className="text-foreground">{serviceLabel}</b>{" "}
          {services === 1 ? "service" : "services"}
        </span>
        <span title="Databases created as OtterDeploy resources. Databases in Compose count as services.">
          <b className="text-foreground">{databases}</b> managed{" "}
          {databases === 1 ? "database" : "databases"}
        </span>
        <span title="Enabled public proxy routes managed by OtterDeploy. Private and external routes are excluded.">
          <b className="text-foreground">{routes}</b> public proxy{" "}
          {routes === 1 ? "route" : "routes"}
        </span>
      </div>
    </Link>
  );
}
