/**
 * The project list: the org home (`/$orgSlug`) and `/$orgSlug/projects`.
 * One component for both addresses, so the two can never drift apart.
 */
import { useState } from "react";

import { PlusSignIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useLiveQuery } from "@tanstack/react-db";
import { useLoaderData } from "@tanstack/react-router";

import { CreateProjectDialog } from "@/features/projects/components/create-project-dialog";
import { ProjectList } from "@/features/projects/components/project-list";
import { ProjectsEmpty } from "@/features/projects/components/projects-empty";
import { ProjectsSkeleton } from "@/features/projects/components/projects-skeleton";
import { projectCollection } from "@/features/projects/data/project";
import { Page, PageHeader } from "@/shared/components/page";
import { Button } from "@/shared/components/ui/button";
import { ErrorState } from "@/shared/components/ui/error-state";
import { orpc, queryClient } from "@/shared/server/orpc";

export function ProjectsHome({ orgSlug }: { orgSlug: string }) {
  // One dialog for both states, rendered at a fixed spot so the empty -> list
  // flip a create causes cannot unmount it mid-create (see ProjectsEmpty).
  const [createOpen, setCreateOpen] = useState(false);
  return (
    <>
      <CreateProjectDialog open={createOpen} onOpenChange={setCreateOpen} />
      <ProjectsBody orgSlug={orgSlug} onNewProject={() => setCreateOpen(true)} />
    </>
  );
}

function ProjectsBody({ orgSlug, onNewProject }: { orgSlug: string; onNewProject: () => void }) {
  const { organization } = useLoaderData({ from: "/_app/$orgSlug" });

  const { data: projects, isLoading } = useLiveQuery((q) => q.from({ todo: projectCollection }));

  const lastError = projectCollection.utils.lastError;

  if (isLoading) return <ProjectsSkeleton />;

  if (lastError)
    return (
      <ErrorState
        title="Couldn't load projects"
        message={lastError.message}
        onRetry={() =>
          void queryClient.invalidateQueries({
            queryKey: orpc.project.list.queryKey(),
          })
        }
      />
    );

  if (projects.length === 0) {
    return <ProjectsEmpty organizationName={organization.name} onNewProject={onNewProject} />;
  }

  return (
    <Page>
      <PageHeader
        title="Projects"
        description="Open a project to manage its services, databases, and routes."
        actions={
          <Button size="sm" onClick={onNewProject}>
            <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} />
            New project
          </Button>
        }
      />
      <ProjectList orgSlug={orgSlug} projects={projects} />
    </Page>
  );
}
