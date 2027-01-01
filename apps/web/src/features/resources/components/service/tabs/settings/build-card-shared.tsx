// Shared plumbing for the service build cards: the resource shape, the
// manifest stage/save path, query invalidation, and the two small layout
// atoms (save row + labelled field row). The Railpack and Dockerfile cards in
// `build-card-railpack.tsx` and `build-card-dockerfile.tsx` build on these.

import type {
  BuildConfig,
  BuildDockerfileConfig,
  BuildRailpackConfig,
} from "@otterdeploy/shared/build-config";

import { RESOURCE_COLLECTION_KEY } from "@/features/resources/data/resource";
import { isGitlabRef } from "@/features/resources/lib/repo-url";
import { Button } from "@/shared/components/ui/button";
import { orpc, queryClient } from "@/shared/server/orpc";

export interface ServiceBuildResource {
  projectId: string;
  name: string;
  /** Stored build config, straight off the resource-list contract. Already
   *  the discriminated union, so read `builder` and narrow on it. */
  buildConfig?: BuildConfig | null;
}

/** Stage `build` for a git service into the manifest. Throws (surfaced via the
 *  caller's toast) if there's no saved manifest or the service isn't git. */
export async function stageBuildConfig(
  resource: ServiceBuildResource,
  nextBuild: BuildRailpackConfig | BuildDockerfileConfig,
): Promise<void> {
  const current = await orpc.project.manifest.get.call({
    id: resource.projectId,
  });
  const base = current.manifest;
  if (!base) {
    throw new Error("No manifest saved yet, so build settings can't be updated.");
  }
  const svc = base.services[resource.name];
  if (!svc || svc.source !== "git") {
    throw new Error("Build settings apply only to git-sourced services.");
  }
  const next = {
    ...base,
    services: {
      ...base.services,
      [resource.name]: { ...svc, build: nextBuild },
    },
  };
  await orpc.project.manifest.save.call({
    projectId: resource.projectId,
    manifest: next,
    expectedVersion: current.version,
  });
}

/**
 * The settings of a service that moves to another host, minus the empty ones
 * its manifest never mentioned. Empty there means "whatever is live"; written
 * out it means "none", and the move would come with a change to the running
 * service that nobody asked for.
 */
function withoutUndeclared<T extends object>(settings: T, declared: object): Partial<T> {
  const kept: Partial<T> = { ...settings };
  for (const key in settings) {
    if (!settings[key] && !(key in declared)) delete kept[key];
  }
  return kept;
}

/** Stage the git `source` block (repo / branch / subdir / image target) for a
 *  service into the manifest: same pending-changes → Deploy path as the build
 *  card. Throws (surfaced via the caller's toast) if there's no saved manifest
 *  or the service isn't git-sourced. */
export async function stageSource(
  resource: ServiceBuildResource,
  next: {
    repo: string | null;
    branch: string | null;
    sourceSubdir: string | null;
    imageRepository: string | null;
    /** Per-service PR-preview opt-in (manifest `previews`). */
    previews: boolean;
  },
): Promise<void> {
  const current = await orpc.project.manifest.get.call({
    id: resource.projectId,
  });
  const base = current.manifest;
  if (!base) {
    throw new Error("No manifest saved yet, so the source can't be updated.");
  }
  const svc = base.services[resource.name];
  if (!svc || svc.source !== "git") {
    throw new Error("Source settings apply only to git-sourced services.");
  }
  const settings = {
    sourceSubdir: next.sourceSubdir,
    imageRepository: next.imageRepository,
    previews: next.previews,
  };
  const nextManifest = {
    ...base,
    services: {
      ...base.services,
      [resource.name]: {
        ...svc,
        // Schema types `repo` as string|undefined (never null): omit when cleared.
        repo: next.repo ?? undefined,
        branch: next.branch,
        ...(isGitlabRef(svc.repo ?? "") === isGitlabRef(next.repo ?? "")
          ? settings
          : withoutUndeclared(settings, svc)),
      },
    },
  };
  await orpc.project.manifest.save.call({
    projectId: resource.projectId,
    manifest: nextManifest,
    expectedVersion: current.version,
  });
}

export async function invalidateAfterSave(projectId: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: orpc.project.manifest.diff.queryKey({
        input: { projectId },
      }),
    }),
    queryClient.invalidateQueries({
      queryKey: orpc.project.manifest.get.queryKey({
        input: { id: projectId },
      }),
    }),
    queryClient.invalidateQueries({ queryKey: RESOURCE_COLLECTION_KEY }),
  ]);
}

export const trimToNull = (value: string) => {
  const t = value.trim();
  return t.length > 0 ? t : null;
};

export function SaveRow({
  dirty,
  pending,
  onSave,
}: {
  dirty: boolean;
  pending: boolean;
  onSave: () => void;
}) {
  return (
    <div className="flex justify-end px-3 py-2.5">
      <Button type="button" size="sm" disabled={!dirty || pending} onClick={onSave}>
        {pending ? "Saving…" : "Save"}
      </Button>
    </div>
  );
}

export function BuildFieldRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-4 border-b border-border/40 px-3 py-2.5">
      <div className="flex w-40 shrink-0 flex-col pt-1">
        <span className="text-[12px] text-foreground">{label}</span>
        <span className="text-[11px] text-muted-foreground">{hint}</span>
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
