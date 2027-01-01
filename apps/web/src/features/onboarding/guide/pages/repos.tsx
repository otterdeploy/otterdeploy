import { useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { orpc, queryClient } from "@/shared/server/orpc";

import { AskFooter, GuideShell } from "../guide-shell";
import { PaneTable, Pill, Said, answerCell, questionCell } from "../parts";
import { useGuide } from "../use-guide";
import { ConnectGithub, RepoPicker } from "./repo-picker";

export function ReposPage() {
  const { state, update, next } = useGuide();

  const providers = useQuery(orpc.git.list.queryOptions({ input: undefined }));
  const installations = (providers.data ?? []).flatMap((p) =>
    p.installations.filter((i) => !i.revokedAt && !i.suspendedAt),
  );
  const repoLists = useQueries({
    queries: installations.map((inst) =>
      orpc.git.listRepos.queryOptions({ input: { installationId: inst.id } }),
    ),
  });
  const refresh = useMutation({
    ...orpc.git.refreshRepos.mutationOptions(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.git.listRepos.key() }),
    onError: (err) => toast.error(err.message),
  });

  const repos = repoLists.flatMap((q) => q.data ?? []);
  const loadingRepos = providers.isPending || repoLists.some((q) => q.isPending);
  const picked = repos.filter((r) => state.repoIds.includes(r.id));
  const connected = installations.length > 0;

  return (
    <GuideShell
      ask={
        <>
          {!connected && !providers.isPending ? (
            <ConnectGithub hasProvider={(providers.data ?? []).some((p) => p.kind === "github")} />
          ) : null}
          {connected ? (
            <RepoPicker
              repos={repos}
              accounts={installations.map((i) => i.accountLogin).join(", ")}
              loading={loadingRepos}
              refreshing={refresh.isPending}
              onRefresh={() =>
                installations.forEach((i) => refresh.mutate({ installationId: i.id }))
              }
            />
          ) : null}
          {providers.isPending ? <Said tone="busy">Checking for a GitHub connection…</Said> : null}
        </>
      }
      footer={
        <AskFooter
          primary={{ label: "Continue to domain", onClick: next, disabled: picked.length === 0 }}
          link={
            picked.length === 0
              ? {
                  label: "Read nothing now",
                  onClick: () => {
                    update((s) => ({ ...s, repoIds: [], readAt: null }));
                    next();
                  },
                }
              : undefined
          }
        />
      }
      pane={
        <PaneTable
          title="Repositories"
          sub={picked.length > 0 ? `${picked.length} to read` : "none yet"}
          columns={[
            { label: "Repository" },
            { label: "What we read", className: "w-[40%]" },
            { label: "Status", className: "w-[16%]" },
          ]}
        >
          {picked.map((repo) => (
            <tr key={repo.id}>
              <td className={answerCell}>
                <span className="font-mono text-[12.5px]">{repo.fullName}</span>
              </td>
              <td className={questionCell}>Layout, Dockerfiles, package.json, .env.example</td>
              <td className={questionCell}>
                {state.findings[repo.id] && state.readAt ? (
                  <Pill tone="ok">read</Pill>
                ) : (
                  <Pill>waits</Pill>
                )}
              </td>
            </tr>
          ))}
        </PaneTable>
      }
    />
  );
}
