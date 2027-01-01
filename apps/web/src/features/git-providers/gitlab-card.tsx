/**
 * The connected GitLab on the Git providers page: one row per access token.
 * Same card as the GitHub App's (./provider-card.tsx); what differs is that a
 * token can be added, replaced, and runs out.
 */

import { useState } from "react";

import { MoreVerticalIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Link, useParams } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";

import { SvglLogo } from "@/shared/components/brand/svgl-logo";
import { Button } from "@/shared/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/shared/components/ui/dropdown-menu";
import { cn } from "@/shared/lib/utils";

import { GitlabDialog, type GitlabTarget } from "./gitlab-dialog";
import { RefreshButton, StatusBadge, useDisconnect } from "./provider-card-parts";
import {
  formatRelative,
  type InstallationView,
  PROVIDER_SEARCH,
  type ProviderView,
} from "./shared";
import { tokenExpiry } from "./token-expiry";

export function ConnectedGitlabCard({ provider }: { provider: ProviderView }) {
  const { orgSlug } = useParams({ from: "/_app/$orgSlug/_shell/workspace/git/" });
  const [target, setTarget] = useState<GitlabTarget | null>(null);
  const { host } = provider;
  // With nothing connected any more, another GitLab may be connected instead.
  const inUse = provider.installations.some((installation) => !installation.revokedAt);

  return (
    <div className="rounded-md border bg-card p-4">
      <div className="flex items-center gap-3">
        <SvglLogo search={PROVIDER_SEARCH.gitlab} fallback="GitLab" size={28} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <Link
            to="/$orgSlug/workspace/git/$providerId"
            params={{ orgSlug, providerId: provider.id }}
            className="text-[13.5px] font-semibold hover:text-primary hover:underline"
          >
            {provider.displayName}
          </Link>
          <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[10.5px] font-medium tracking-wider text-muted-foreground uppercase">
            Access token
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setTarget(inUse ? { host } : {})}
          className="text-muted-foreground"
        >
          Add token
        </Button>
      </div>

      <ul className="mt-3 divide-y border-t">
        {provider.installations.map((installation) => (
          <ConnectionRow
            key={installation.id}
            installation={installation}
            host={host}
            onReplace={() =>
              setTarget({
                host,
                replace: {
                  installationId: installation.id,
                  accountLogin: installation.accountLogin,
                },
              })
            }
          />
        ))}
      </ul>

      <GitlabDialog target={target} onClose={() => setTarget(null)} />
    </div>
  );
}

function ConnectionRow({
  installation,
  host,
  onReplace,
}: {
  installation: InstallationView;
  host: string;
  onReplace: () => void;
}) {
  const expiry = installation.revokedAt ? null : tokenExpiry(installation.tokenExpiresOn);
  return (
    <li className="flex items-center gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-mono text-[12px]">{installation.accountLogin}</span>
          <StatusBadge installation={installation} />
        </div>
        <div className="mt-0.5 text-[11px] text-muted-foreground">
          {installation.repoCount ?? "–"} repos
          {" · connected "}
          {formatRelative(installation.createdAt)}
          {expiry ? (
            <>
              {" · "}
              <span
                className={cn(
                  expiry.tone === "expired" && "text-destructive",
                  expiry.tone === "soon" && "text-warning",
                )}
              >
                {expiry.label}
              </span>
            </>
          ) : null}
        </div>
      </div>
      {installation.revokedAt ? null : (
        <RefreshButton installationId={installation.id} onReplaceToken={onReplace} />
      )}
      <ConnectionActions installation={installation} host={host} onReplace={onReplace} />
    </li>
  );
}

function ConnectionActions({
  installation,
  host,
  onReplace,
}: {
  installation: InstallationView;
  host: string;
  onReplace: () => void;
}) {
  const { t } = useTranslation();
  const disconnect = useDisconnect();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button size="icon-sm" variant="ghost" aria-label={t("common.more")} />}
      >
        <HugeiconsIcon icon={MoreVerticalIcon} strokeWidth={2} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem onClick={onReplace}>Replace token</DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => window.open(`https://${host}`, "_blank", "noopener,noreferrer")}
        >
          Open GitLab
        </DropdownMenuItem>
        {installation.revokedAt ? null : (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={() => disconnect.mutate({ installationId: installation.id })}
              disabled={disconnect.isPending}
            >
              Disconnect
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
