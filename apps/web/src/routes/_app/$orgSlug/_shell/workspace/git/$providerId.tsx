import { idSchema } from "@otterdeploy/shared/id";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";

import {
  DeleteButton,
  GeneralTab,
  PermissionsTab,
  ResourcesTab,
} from "@/features/git-providers/app-detail";
import { GitlabGeneralTab } from "@/features/git-providers/gitlab-detail";
import { Page, PageHeader } from "@/shared/components/page";
import { ErrorState } from "@/shared/components/ui/error-state";
import { Spinner } from "@/shared/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/shared/components/ui/tabs";
import { orpc, queryClient } from "@/shared/server/orpc";

// Never fetched: the query is disabled whenever the URL's id fails to parse,
// so this branded stand-in only satisfies the input type.
const INVALID_PROVIDER_ID = idSchema.gitProvider.parse("gitp_invalid");

export const Route = createFileRoute("/_app/$orgSlug/_shell/workspace/git/$providerId")({
  staticData: { crumb: "Git provider" },
  component: GitProviderDetailRoute,
  loader: ({ params }) => {
    // Best-effort prefetch: a malformed id in the URL just skips it (the
    // component surfaces the error state).
    const providerId = idSchema.gitProvider.safeParse(params.providerId);
    if (!providerId.success) return;
    void queryClient
      .prefetchQuery(
        orpc.git.getProvider.queryOptions({
          input: { providerId: providerId.data },
        }),
      )
      .catch(() => undefined);
  },
});

function GitProviderDetailRoute() {
  const { orgSlug, providerId: rawProviderId } = Route.useParams();
  const navigate = useNavigate();

  // Brand the URL param at this boundary. On a malformed id the query stays
  // disabled and the error state below renders, same surface as a server
  // rejection.
  const parsedProviderId = idSchema.gitProvider.safeParse(rawProviderId);
  const providerId = parsedProviderId.success ? parsedProviderId.data : INVALID_PROVIDER_ID;

  const query = useQuery({
    ...orpc.git.getProvider.queryOptions({ input: { providerId } }),
    enabled: parsedProviderId.success,
  });

  const del = useMutation({
    ...orpc.git.deleteProvider.mutationOptions(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: orpc.git.list.queryKey({ input: undefined }),
      });
      toast.success("Git provider deleted");
      void navigate({ to: "/$orgSlug/workspace/git", params: { orgSlug } });
    },
    onError: (err) => toast.error(err.message ?? "Delete failed"),
  });

  if (query.isLoading) {
    return (
      <Page>
        <div className="flex flex-1 items-center justify-center py-20">
          <Spinner className="size-5" />
        </div>
      </Page>
    );
  }

  if (query.isError || !query.data) {
    return (
      <Page>
        <ErrorState
          title="Couldn't load this Git provider"
          message={query.error?.message}
          onRetry={() => void query.refetch()}
        />
      </Page>
    );
  }

  const provider = query.data;
  const isGitlab = provider.kind === "gitlab";

  return (
    <Page>
      <PageHeader
        title={provider.displayName}
        description={
          isGitlab
            ? "GitLab used to deploy this organization's services."
            : "GitHub App used to deploy this organization's services on push."
        }
        actions={
          <DeleteButton
            pending={del.isPending}
            onDelete={() => del.mutate({ providerId })}
          />
        }
      />

      <Tabs defaultValue="general" className="gap-5">
        <TabsList>
          <TabsTrigger value="general">General</TabsTrigger>
          {isGitlab ? null : <TabsTrigger value="permissions">Permissions</TabsTrigger>}
          <TabsTrigger value="resources">Resources</TabsTrigger>
        </TabsList>

        <TabsContent value="general">
          {isGitlab ? <GitlabGeneralTab provider={provider} /> : <GeneralTab provider={provider} />}
        </TabsContent>
        <TabsContent value="permissions">
          <PermissionsTab provider={provider} />
        </TabsContent>
        <TabsContent value="resources">
          <ResourcesTab orgSlug={orgSlug} providerId={providerId} />
        </TabsContent>
      </Tabs>
    </Page>
  );
}
