import { ID_PREFIX, zSlug } from "@otterdeploy/shared/id";
import { createFileRoute, redirect } from "@tanstack/react-router";
import * as z from "zod";

import { useInstallCallbackToast } from "@/features/git-providers/install-callback-toast";
import { GuidePage } from "@/features/onboarding/guide/guide";
import { PAGES, isPage, parseState, type Page } from "@/features/onboarding/guide/model";
import { GuideProvider } from "@/features/onboarding/guide/use-guide";
import { organizationsQuery, sessionQuery } from "@/lib/auth-queries";
import { actInOrganization } from "@/shared/server/acting-organization";
import { orpc, queryClient } from "@/shared/server/orpc";

/**
 * The first-run onboarding guide. A person with no workspace starts on the
 * workspace page; one whose workspace has an unfinished guide resumes on the
 * page they left (`onboarding.get`). A workspace that never started the guide,
 * or already launched it, is sent into the app: the guide is first-run only.
 */
export const Route = createFileRoute("/onboarding/")({
  validateSearch: z.object({ page: z.enum(PAGES).optional().catch(undefined) }),
  staticData: { crumb: "Set up otterdeploy" },
  beforeLoad: async () => {
    const [session, organizations] = await Promise.all([
      queryClient.ensureQueryData(sessionQuery),
      queryClient.ensureQueryData(organizationsQuery),
    ]);
    if (!session || organizations === null) throw redirect({ to: "/sign-in" });
    const active =
      organizations.find((o) => o.id === session.session.activeOrganizationId) ??
      organizations[0] ??
      null;
    return {
      user: { name: session.user.name, email: session.user.email },
      org: active ? { id: active.id, slug: active.slug, name: active.name } : null,
    };
  },
  loader: async ({ context }) => {
    if (!context.org) return { progress: null };
    actInOrganization(context.org.id);
    const progress = await orpc.onboarding.get.call();
    if (progress.launchedAt || progress.page === null) {
      const slug = zSlug(ID_PREFIX.project).safeParse(progress.projectSlug);
      if (slug.success) {
        throw redirect({
          to: "/$orgSlug/projects/$projectSlug",
          params: { orgSlug: context.org.slug, projectSlug: slug.data },
        });
      }
      throw redirect({ to: "/$orgSlug", params: { orgSlug: context.org.slug } });
    }
    return { progress };
  },
  component: OnboardingRoute,
});

function OnboardingRoute() {
  // The GitHub install callback lands here (`returnTo`), outside the app shell
  // that normally reads its result.
  useInstallCallbackToast();
  const { user, org } = Route.useRouteContext();
  const { progress } = Route.useLoaderData();
  const search = Route.useSearch();

  let page: Page = "workspace";
  if (org) {
    const resumed = search.page ?? (isPage(progress?.page) ? progress.page : "repos");
    page = resumed === "workspace" ? "repos" : resumed;
  }

  return (
    <GuideProvider
      key={org?.id ?? "new"}
      page={page}
      org={org}
      user={user}
      initialState={parseState(progress?.state)}
      launched={null}
    >
      <GuidePage page={page} />
    </GuideProvider>
  );
}
