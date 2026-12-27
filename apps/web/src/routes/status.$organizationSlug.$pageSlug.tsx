import { env } from "@otterdeploy/env/web";
/**
 * Public status page: `/status/<org>/<slug>`. Lives OUTSIDE the /_app guard:
 * the reader has no account. Data comes from the anonymous HTTP route
 * (`/api/public/status/...`, apps/server) and is parsed with the shared
 * allowlist schema, so a field the server should not have sent fails here
 * rather than rendering.
 *
 * A private page, a draft, an unknown slug and a bad slug all read the same:
 * unavailable. There is nothing for a visitor to learn from the difference.
 */
import { publicStatusPageSchema } from "@otterdeploy/shared/monitoring-public";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Result } from "better-result";

import { PublicPage } from "@/features/monitoring/public-page";
import { Skeleton } from "@/shared/components/ui/skeleton";

export const Route = createFileRoute("/status/$organizationSlug/$pageSlug")({
  staticData: { crumb: "Status" },
  component: RouteComponent,
});

async function fetchPublicPage(organizationSlug: string, pageSlug: string) {
  const url = `${env.VITE_SERVER_URL}/api/public/status/${encodeURIComponent(organizationSlug)}/${encodeURIComponent(pageSlug)}`;
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) return null;
  const parsed = await Result.tryPromise({
    try: async () => publicStatusPageSchema.parse(await response.json()),
    catch: (error) => error,
  });
  return parsed.isOk() ? parsed.value : null;
}

function RouteComponent() {
  const { organizationSlug, pageSlug } = Route.useParams();
  const page = useQuery({
    queryKey: ["public-status", organizationSlug, pageSlug],
    queryFn: () => fetchPublicPage(organizationSlug, pageSlug),
    staleTime: 0,
    retry: false,
    refetchInterval: 60_000,
    meta: { suppressErrorToast: true },
  });

  return (
    <main className="mx-auto w-full max-w-2xl px-6 py-12">
      {page.isPending ? (
        <Skeleton className="h-48 w-full" />
      ) : page.data ? (
        <PublicPage page={page.data} />
      ) : (
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-semibold tracking-tight">Status page unavailable</h1>
          <p className="text-sm text-muted-foreground">
            This page is private, not yet published, or does not exist.
          </p>
        </div>
      )}
    </main>
  );
}
