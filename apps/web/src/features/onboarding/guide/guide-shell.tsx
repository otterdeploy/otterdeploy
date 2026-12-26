/**
 * The guide's frame (KaitoSec onboarding guide anatomy, otterdeploy tokens):
 * brand and account on top, the four phases, then one split card. The left
 * column asks one question; the right shows the workspace being built.
 */
import type { ReactNode } from "react";

import { ArrowDown01Icon, Logout01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";

import { authClient } from "@/lib/auth-client";
import { clearAuthCache } from "@/lib/auth-queries";
import { OtterdeployLogo } from "@/shared/components/brand/otterdeploy-logo";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/shared/components/ui/dropdown-menu";
import { cn } from "@/shared/lib/utils";

import { BuildNav, initialsOf } from "./build-nav";
import { PAGE_PHASE, PAGES, PHASES, type Page } from "./model";
import { Hint } from "./parts";
import { useGuide } from "./use-guide";

export { AskFooter, type FooterAction } from "./ask-footer";

function Account() {
  const { user } = useGuide();
  const navigate = useNavigate();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="inline-flex h-8 items-center gap-2 rounded-full bg-card pr-2.5 pl-1 text-[13px] ring-1 ring-border transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
        }
      >
        <span className="grid size-6 place-items-center rounded-full bg-muted text-[10px] font-semibold ring-1 ring-border ring-inset">
          {initialsOf(user.name || user.email)}
        </span>
        <span className="max-w-48 truncate max-sm:hidden">{user.email}</span>
        <HugeiconsIcon
          icon={ArrowDown01Icon}
          strokeWidth={2}
          className="size-3 text-muted-foreground"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          onClick={async () => {
            await authClient.signOut();
            clearAuthCache();
            void navigate({ to: "/sign-in", replace: true });
          }}
        >
          <HugeiconsIcon icon={Logout01Icon} strokeWidth={1.8} />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Phases({ page }: { page: Page }) {
  const { t } = useTranslation();
  const { go, launched } = useGuide();
  const at = launched ? PHASES.length : PHASES.indexOf(PAGE_PHASE[page]);
  return (
    <ol aria-label={t("onboarding.progress")} className="flex items-center gap-3">
      {PHASES.map((phase, i) => {
        const state = i < at ? "done" : i === at ? "now" : "next";
        // A done phase opens its first page, except the workspace (already
        // created) and the sources once read (they would re-read).
        const target = PAGES.find(
          (p) => PAGE_PHASE[p] === phase && p !== "workspace" && p !== "reading",
        );
        const canGo =
          state === "done" && target !== undefined && !launched && phase !== "workspace";
        const inner = (
          <>
            <span
              className={cn(
                "grid size-[22px] place-items-center rounded-full text-[11.5px] font-medium ring-1 ring-foreground/18 ring-inset",
                state === "done" && "bg-foreground text-background ring-0",
                state === "now" && "ring-[1.5px] ring-foreground",
              )}
            >
              {state === "done" ? (
                <HugeiconsIcon icon={Tick02Icon} strokeWidth={2.5} className="size-3" />
              ) : (
                i + 1
              )}
            </span>
            <span className={cn(state !== "now" && "max-sm:hidden")}>
              {t(`onboarding.phases.${phase}`)}
            </span>
          </>
        );
        return (
          <li key={phase} className="flex items-center gap-3">
            {i > 0 ? <span aria-hidden className="h-px w-4 bg-border sm:w-10" /> : null}
            <span
              aria-current={state === "now" ? "step" : undefined}
              className={cn(
                "flex items-center gap-2 text-[13.5px]",
                state === "next" ? "text-muted-foreground" : "text-foreground",
                state === "now" && "font-medium",
              )}
            >
              {canGo ? (
                <button
                  type="button"
                  onClick={() => go(target)}
                  className="flex items-center gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {inner}
                </button>
              ) : (
                inner
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function GuideShell({
  ask,
  footer,
  pane,
  title,
  eyebrow,
}: {
  ask: ReactNode;
  footer: ReactNode;
  pane: ReactNode;
  /** Overrides the page's question (the launch view). */
  title?: string;
  eyebrow?: string;
}) {
  const { t } = useTranslation();
  const { page } = useGuide();
  const question = title ?? t(`onboarding.pages.${page}.question`);
  return (
    <div className="relative flex min-h-svh flex-col items-center overflow-hidden bg-background px-4 pt-5 pb-5 sm:px-6">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(color-mix(in_oklab,var(--foreground)_5%,transparent)_1px,transparent_1px),linear-gradient(90deg,color-mix(in_oklab,var(--foreground)_5%,transparent)_1px,transparent_1px)] mask-[linear-gradient(to_bottom,transparent_40%,#000)] bg-size-[64px_64px]"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(60rem_30rem_at_50%_100%,color-mix(in_oklab,var(--sidebar-primary)_9%,transparent),transparent_70%)]"
      />
      <header className="relative grid h-10 w-full max-w-[1240px] grid-cols-[1fr_auto_1fr] items-center">
        <span className="col-start-2">
          <OtterdeployLogo size={24} />
        </span>
        <span className="justify-self-end">
          <Account />
        </span>
      </header>
      <div className="relative my-5">
        <Phases page={page} />
      </div>
      <main className="relative grid w-full max-w-[1240px] flex-1 overflow-hidden rounded-[14px] bg-card shadow-[0_24px_48px_-32px_oklch(0_0_0/25%)] ring-1 ring-foreground/10 lg:max-h-[700px] lg:min-h-[600px] lg:grid-cols-[400px_minmax(0,1fr)]">
        <section className="flex min-h-0 flex-col overflow-y-auto border-border p-6 max-lg:border-b sm:p-10 lg:border-r">
          <div className="mb-3 font-mono text-[11.5px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
            {eyebrow ?? t(`onboarding.pages.${page}.eyebrow`)}
          </div>
          <h1 className="mb-6 flex items-start gap-2 text-2xl leading-[30px] font-semibold tracking-[-0.02em] text-balance">
            {question}
            {title ? null : <Hint text={t(`onboarding.pages.${page}.tip`)} className="mt-2" />}
          </h1>
          <div
            key={page}
            className="flex flex-1 flex-col gap-4 motion-safe:animate-in motion-safe:duration-200 motion-safe:fade-in-0 motion-safe:slide-in-from-right-1"
          >
            {ask}
          </div>
          {footer}
        </section>
        <section
          aria-label="Preview"
          className="grid min-h-0 bg-foreground/[0.025] p-2 sm:p-8 lg:grid-cols-[184px_minmax(0,1fr)]"
        >
          <BuildNav />
          <div className="min-w-0 overflow-y-auto rounded-xl bg-card p-2 ring-1 ring-border sm:p-5 lg:rounded-l-none">
            {pane}
          </div>
        </section>
      </main>
      <footer className="relative mt-4 flex gap-4 rounded-full bg-card/80 px-3 py-1 text-xs text-muted-foreground ring-1 ring-border">
        <span>otterdeploy</span>
        <a href="https://otterdeploy.com/docs" className="hover:text-foreground">
          Docs
        </a>
      </footer>
    </div>
  );
}
