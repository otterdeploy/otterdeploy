/** Connecting GitHub and picking the repositories the guide reads. */
import { useState } from "react";

import {
  GithubIcon,
  Plug01Icon,
  RefreshIcon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import { ConnectDialog } from "@/features/git-providers/connect-dialog";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { Spinner } from "@/shared/components/ui/spinner";
import { orpc } from "@/shared/server/orpc";

import { useGuide } from "../use-guide";

const RETURN_TO = "/onboarding?page=repos";

export function ConnectGithub({ hasProvider }: { hasProvider: boolean }) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const connect = useMutation({
    ...orpc.git.startConnect.mutationOptions(),
    onSuccess: (res) => {
      window.location.href = res.redirectUrl;
    },
    onError: (err) => toast.error(err.message),
  });
  return (
    <>
      <div className="flex items-center gap-3 rounded-[10px] p-3 ring-1 ring-border ring-inset">
        <span className="grid size-8 place-items-center rounded-lg bg-muted ring-1 ring-border ring-inset">
          <HugeiconsIcon icon={GithubIcon} strokeWidth={1.8} className="size-[18px]" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col text-[13px]">
          <span className="text-[13.5px] font-medium">GitHub</span>
          <span className="text-muted-foreground">
            Read-only. You choose the repositories on GitHub.
          </span>
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={connect.isPending}
          onClick={() =>
            hasProvider
              ? connect.mutate({ kind: "github", returnTo: RETURN_TO })
              : setDialogOpen(true)
          }
        >
          {connect.isPending ? <Spinner /> : <HugeiconsIcon icon={Plug01Icon} strokeWidth={1.8} />}
          Connect
        </Button>
      </div>
      <ConnectDialog open={dialogOpen} onOpenChange={setDialogOpen} returnTo={RETURN_TO} />
    </>
  );
}

interface PickerRepo {
  id: string;
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string | null;
}

export function RepoPicker(props: {
  repos: PickerRepo[];
  accounts: string;
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const { state, update } = useGuide();
  const [query, setQuery] = useState("");
  const repos = props.repos;
  const loadingRepos = props.loading;
  const shown = repos
    .filter((r) => r.fullName.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => a.fullName.localeCompare(b.fullName));
  const toggle = (id: string) =>
    update((s) => ({
      ...s,
      repoIds: s.repoIds.includes(id) ? s.repoIds.filter((x) => x !== id) : [...s.repoIds, id],
      // A different set of repositories needs a fresh read.
      readAt: null,
    }));
  return (
    <>
      <div className="relative">
        <HugeiconsIcon
          icon={Search01Icon}
          strokeWidth={1.8}
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          aria-label="Search repositories"
          placeholder="Search repositories"
          className="pr-24 pl-9"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="absolute top-1/2 right-3 -translate-y-1/2 font-mono text-[11.5px] text-muted-foreground">
          {repos.length} available
        </span>
      </div>
      <div className="flex items-center justify-between font-mono text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
        <span>
          {props.accounts} · {shown.length}
        </span>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-sm normal-case hover:text-foreground"
          onClick={props.onRefresh}
          disabled={props.refreshing}
          title="Sync the list from GitHub"
        >
          {props.refreshing ? (
            <Spinner className="size-3" />
          ) : (
            <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.8} className="size-3" />
          )}
          Refresh
        </button>
      </div>
      <ul className="-mt-1 flex max-h-[300px] flex-col overflow-y-auto">
        {loadingRepos ? (
          <li className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
            <Spinner className="size-4" /> Loading repositories…
          </li>
        ) : null}
        {shown.map((repo) => {
          const on = state.repoIds.includes(repo.id);
          return (
            <li
              key={repo.id}
              className="flex items-center gap-2.5 border-t border-border py-1.5 first:border-t-0"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-mono text-[12.5px] font-medium">
                  {repo.fullName}
                </span>
                <span className="text-xs text-muted-foreground">
                  {repo.isPrivate ? "private" : "public"}
                  {repo.defaultBranch ? ` · ${repo.defaultBranch}` : ""}
                </span>
              </span>
              <Button
                variant={on ? "ghost" : "outline"}
                size="xs"
                aria-pressed={on}
                className={on ? "text-success" : undefined}
                onClick={() => toggle(repo.id)}
              >
                {on ? <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} /> : null}
                Read
              </Button>
            </li>
          );
        })}
        {!loadingRepos && shown.length === 0 ? (
          <li className="py-3 text-sm text-muted-foreground">
            {repos.length === 0
              ? "No repositories yet. Give the app access on GitHub, then Refresh."
              : "No repository matches."}
          </li>
        ) : null}
      </ul>
    </>
  );
}
