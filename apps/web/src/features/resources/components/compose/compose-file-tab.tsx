import type { StackGrants } from "@otterdeploy/api/stack/compose/grants";

/**
 * The Compose tab: the files a stack is made of.
 *
 *   - an inline stack edits them, and saves through `compose.updateContent`;
 *   - a staged one (not deployed yet) edits the copy in the manifest, which is
 *     what its first deploy reads;
 *   - a git stack only shows its file. It lives in the repo and is resolved at
 *     build time, so an edit here would be overwritten.
 */
import { useState } from "react";

import { idSchema } from "@otterdeploy/shared/id";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import {
  invalidateManifestConsumers,
  stageManifestChange,
} from "@/features/projects/hooks/use-manifest-stage";
import { RESOURCE_COLLECTION_KEY } from "@/features/resources/data/resource";
import { CodeEditor } from "@/shared/components/code-editor/code-editor";
import { ErrorState } from "@/shared/components/ui/error-state";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { orpc, queryClient } from "@/shared/server/orpc";

import { StackFileBar } from "./stack-file-bar";
import { StackFileEditor } from "./stack-file-editor";
import { type StackAccess, StackFileNotices } from "./stack-file-notices";
import {
  composeMissingGrants,
  type savePayload,
  type StackFiles,
  stackFilesOf,
  withSavedFiles,
} from "./stack-files";
import { useStackAccess } from "./use-stack-access";

/** A staged stack's files, straight off the manifest. */
export interface DraftStackFiles {
  composeContent: string | null;
  composePath?: string | null;
  files?: Array<{ path: string; content: string }>;
}

/** What a staged stack's unsaved edits are remembered under. */
export const draftStackKey = (projectId: string, name: string) => `${projectId}:compose:${name}`;

/** A deployed stack. `redeploy` is the panel's own, so the header button and
 *  this tab cannot run two at once. */
export function LiveComposeFileTab({
  projectId,
  resourceId,
  source,
  redeploy,
}: {
  projectId: string;
  resourceId: string;
  source: "inline" | "git";
  redeploy: { run: () => void; pending: boolean };
}) {
  const { t } = useTranslation();
  const input = { projectId, resourceId };
  const stack = useQuery(orpc.compose.get.queryOptions({ input }));
  const held: StackGrants = {
    dockerSocket: stack.data?.dockerSocketGranted ?? false,
    capabilities: stack.data?.grantedCapabilities ?? [],
  };
  const changeAccess = useStackAccess(input, held);

  const save = useMutation({
    ...orpc.compose.updateContent.mutationOptions(),
    onSuccess: (stored) => {
      queryClient.setQueryData(orpc.compose.get.queryKey({ input }), stored);
      // The graph card reads the parsed service summary off the resource list.
      void queryClient.invalidateQueries({ queryKey: RESOURCE_COLLECTION_KEY });
    },
    onError: (err) =>
      toast.error(t("resources.composeFile.saveFailed"), {
        description: err instanceof Error ? err.message : undefined,
      }),
  });

  if (stack.isError && !stack.data) {
    return (
      <ErrorState
        className="m-4 sm:m-6"
        title={t("resources.composeFile.loadFailed")}
        message={stack.error.message}
        onRetry={() => void stack.refetch()}
      />
    );
  }
  if (!stack.data) return <FileSkeleton />;
  const { composeContent } = stack.data;
  if (composeContent === null) return <NoFile repo={source === "git"} />;

  const files = stackFilesOf({ ...stack.data, composeContent });
  const { warnings } = stack.data;
  if (source === "git") {
    const missing = composeMissingGrants(composeContent, held);
    return (
      <RepoFile
        stack={files}
        warnings={warnings}
        access={{ held, missing, change: changeAccess }}
      />
    );
  }
  return (
    <StackFileEditor
      stackKey={resourceId}
      stack={files}
      saving={save.isPending}
      redeploy={redeploy}
      live={{ warnings, held, changeAccess }}
      onSave={async (payload) => {
        const stored = await save.mutateAsync({ ...input, ...payload });
        return stackFilesOf({ ...stored, composeContent: stored.composeContent ?? "" });
      }}
    />
  );
}

/** A stack that has not deployed yet. */
export function DraftComposeFileTab({
  projectId: rawProjectId,
  name,
  source,
  draft,
}: {
  projectId: string;
  /** Manifest key for this stack. */
  name: string;
  source: "inline" | "git";
  draft: DraftStackFiles;
}) {
  const { t } = useTranslation();
  const projectId = idSchema.project.parse(rawProjectId);

  const save = useMutation({
    mutationFn: async (payload: ReturnType<typeof savePayload>) => {
      const { manifest } = await stageManifestChange(projectId, (current) => {
        const spec = current.composes[name];
        if (spec?.source !== "inline") throw new Error(t("resources.composeFile.draftGone"));
        const files = withSavedFiles(spec, payload);
        const next = { ...spec, content: payload.composeContent, ...(files ? { files } : {}) };
        return { ...current, composes: { ...current.composes, [name]: next } };
      });
      const stored = manifest.composes[name];
      if (stored?.source !== "inline") throw new Error(t("resources.composeFile.draftGone"));
      return stackFilesOf({ ...stored, composeContent: stored.content });
    },
    onSuccess: () => invalidateManifestConsumers(projectId),
    onError: (err) =>
      toast.error(t("resources.composeFile.saveFailed"), { description: err.message }),
  });

  if (draft.composeContent === null) return <NoFile repo={source === "git"} />;
  return (
    <StackFileEditor
      stackKey={draftStackKey(projectId, name)}
      stack={stackFilesOf({ ...draft, composeContent: draft.composeContent })}
      saving={save.isPending}
      onSave={(payload) => save.mutateAsync(payload)}
    />
  );
}

/** The compose file of a git stack: the same surface, read-only. */
function RepoFile({
  stack,
  warnings,
  access,
}: {
  stack: StackFiles;
  warnings: readonly string[];
  access: StackAccess;
}) {
  const { t } = useTranslation();
  const [openPath, setOpenPath] = useState<string | null>(null);
  const open = stack.files.find((file) => file.path === openPath) ?? stack.files[0];
  if (!open) return null;
  return (
    <div className="flex flex-1 flex-col pb-4 sm:pb-6">
      <StackFileBar files={stack.files} openPath={open.path} onOpen={setOpenPath} />
      <CodeEditor
        sizing="fill"
        readOnly
        label={open.path}
        language="yaml"
        value={open.saved}
        className="mx-4 sm:mx-6"
      />
      <div className="flex flex-col gap-0.5 px-4 pt-3 text-[12px] sm:px-6">
        <StackFileNotices warnings={warnings} access={access} />
        <p className="text-muted-foreground">{t("resources.stackFromRepo")}</p>
      </div>
    </div>
  );
}

function NoFile({ repo }: { repo: boolean }) {
  const { t } = useTranslation();
  return (
    <p className="px-4 pt-5 text-[12.5px] text-muted-foreground sm:px-6">
      {t(repo ? "resources.composeFile.noFileRepo" : "resources.composeEmpty")}
    </p>
  );
}

/** The editor's own shape: file name, text, actions. */
function FileSkeleton() {
  return (
    <div className="flex flex-1 flex-col gap-3 px-4 py-4 sm:px-6" aria-hidden>
      <Skeleton className="h-5 w-32" />
      <Skeleton className="min-h-60 flex-1 rounded-lg" />
      <Skeleton className="ml-auto h-7 w-48" />
    </div>
  );
}
