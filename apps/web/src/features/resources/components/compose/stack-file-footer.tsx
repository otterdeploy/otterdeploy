/**
 * The bar under the editor: one line on where the file stands, one on what a
 * save does, and the actions. Sticky, so it stays on screen even when the
 * window is too short for the editor's minimum height.
 */
import { Alert02Icon, InformationCircleIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useTranslation } from "react-i18next";

import type { CodeProblem } from "@/shared/components/code-editor/code-editor";

import { Button } from "@/shared/components/ui/button";
import { Kbd } from "@/shared/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";

import { type StackAccess, StackFileNotices } from "./stack-file-notices";

interface StackFileFooterProps {
  problem: CodeProblem | null;
  /** What the compose file asks for and does not get. */
  warnings: readonly string[];
  /** Absent for a staged stack: there is nothing to allow it to yet. */
  access?: StackAccess;
  onGoToProblem: () => void;
  editedCount: number;
  /** An edited file was saved by someone else since the edit started. */
  outdated: boolean;
  converted: boolean;
  savedNotLive: boolean;
  canSave: boolean;
  saving: boolean;
  redeploy?: { run: () => void; pending: boolean };
  onReset: () => void;
  onSave: (thenRedeploy: boolean) => void;
}

const SAVE_KEYS =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent)
    ? "⌘ S"
    : "Ctrl S";

export function StackFileFooter(props: StackFileFooterProps) {
  const { t } = useTranslation();
  const { canSave, saving, redeploy, editedCount, savedNotLive } = props;
  // Nothing left to save, but the last save is not running yet: the one thing
  // left to do is the redeploy.
  const onlyRedeploy = savedNotLive && editedCount === 0;
  return (
    <div className="sticky bottom-0 mt-1 flex shrink-0 flex-wrap items-center gap-x-4 gap-y-3 bg-card px-4 pt-2 pb-3 sm:px-6">
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5 text-[12px]">
        <Status {...props} />
        <StackFileNotices warnings={props.warnings} access={props.access} />
        <p className="text-muted-foreground">
          {t(redeploy ? "resources.composeFile.saveMeans" : "resources.composeFile.saveMeansDraft")}
        </p>
      </div>
      <div className="ml-auto flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={editedCount === 0 || saving}
          onClick={props.onReset}
        >
          {t("resources.composeFile.reset")}
        </Button>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="sm"
                variant={redeploy ? "outline" : "default"}
                disabled={!canSave}
                onClick={() => props.onSave(false)}
              >
                {saving ? t("common.saving") : t("common.save")}
              </Button>
            }
          />
          <TooltipContent>
            {t("resources.composeFile.saveShortcut")} <Kbd>{SAVE_KEYS}</Kbd>
          </TooltipContent>
        </Tooltip>
        {redeploy ? (
          <Button
            type="button"
            size="sm"
            disabled={redeploy.pending || (!onlyRedeploy && !canSave)}
            onClick={onlyRedeploy ? redeploy.run : () => props.onSave(true)}
          >
            {redeploy.pending
              ? t("resources.composeFile.redeploying")
              : t(
                  onlyRedeploy
                    ? "resources.composeFile.redeploy"
                    : "resources.composeFile.saveAndRedeploy",
                )}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The most important thing that is true of the files right now, if anything. */
function Status({
  problem,
  onGoToProblem,
  editedCount,
  outdated,
  converted,
  savedNotLive,
}: StackFileFooterProps) {
  const { t } = useTranslation();
  if (problem) {
    return (
      <p role="alert" className="flex items-start gap-1.5 text-destructive">
        <HugeiconsIcon
          icon={Alert02Icon}
          strokeWidth={2}
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0"
        />
        <span className="min-w-0 break-words">
          {problem.line === null ? null : (
            <>
              <button
                type="button"
                onClick={onGoToProblem}
                className="rounded-sm font-medium underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                {t("resources.composeFile.line", { line: problem.line })}
              </button>
              {": "}
            </>
          )}
          {problem.message}
        </span>
      </p>
    );
  }
  if (outdated) {
    return (
      <p className="flex items-start gap-1.5 text-warning">
        <HugeiconsIcon
          icon={Alert02Icon}
          strokeWidth={2}
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0"
        />
        {t("resources.composeFile.outdated")}
      </p>
    );
  }
  if (editedCount > 0) {
    return (
      <p className="flex items-center gap-1.5 font-medium">
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
        {t("resources.composeFile.unsaved", { count: editedCount })}
      </p>
    );
  }
  if (savedNotLive) {
    return (
      <p className="flex items-center gap-1.5 font-medium">
        <HugeiconsIcon
          icon={Tick02Icon}
          strokeWidth={2}
          aria-hidden
          className="size-3.5 shrink-0 text-success"
        />
        {t("resources.composeFile.savedNotLive")}
      </p>
    );
  }
  if (!converted) return null;
  return (
    <p className="flex items-start gap-1.5">
      <HugeiconsIcon
        icon={InformationCircleIcon}
        strokeWidth={2}
        aria-hidden
        className="mt-0.5 size-3.5 shrink-0 text-info"
      />
      {t("resources.composeFile.converted")}
    </p>
  );
}
