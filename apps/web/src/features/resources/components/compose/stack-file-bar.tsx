/** The strip above the editor: which file is open, and what can be done to how
 *  it reads. A single-file stack shows its file's name; a multi-file one shows
 *  every file, scrolling sideways when they do not fit. */
import { useTranslation } from "react-i18next";

import { CodeWrapToggle } from "@/shared/components/code-editor/code-wrap-toggle";
import { Button } from "@/shared/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";

import type { StackFile } from "./stack-files";

export function StackFileBar({
  files,
  openPath,
  editedPaths,
  onOpen,
  onFormat,
  formatDisabled = false,
}: {
  files: StackFile[];
  openPath: string;
  editedPaths?: ReadonlySet<string>;
  onOpen: (path: string) => void;
  /** Absent where formatting does not apply (read-only, or not YAML). */
  onFormat?: () => void;
  formatDisabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 items-center gap-2 px-4 pt-4 pb-2 sm:px-6">
      <nav
        aria-label={t("resources.composeFile.files")}
        className="-mx-1 no-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-1 py-0.5"
      >
        {files.map((file) => {
          const edited = editedPaths?.has(file.path) ?? false;
          const body = (
            <>
              <span className="max-w-56 truncate">{file.path}</span>
              {edited ? (
                <span className="size-1.5 shrink-0 rounded-full bg-warning">
                  <span className="sr-only">{t("resources.composeFile.unsavedMark")}</span>
                </span>
              ) : null}
            </>
          );
          if (files.length === 1) {
            return (
              <span
                key={file.path}
                className="inline-flex items-center gap-1.5 font-mono text-[12px] text-muted-foreground"
              >
                {body}
              </span>
            );
          }
          const open = file.path === openPath;
          return (
            <button
              key={file.path}
              type="button"
              aria-current={open ? "true" : undefined}
              title={file.path}
              onClick={() => onOpen(file.path)}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 font-mono text-[12px] transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                open
                  ? "bg-muted font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {body}
            </button>
          );
        })}
      </nav>
      {onFormat ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={formatDisabled}
                onClick={onFormat}
              >
                {t("codeEditor.format")}
              </Button>
            }
          />
          <TooltipContent>{t("codeEditor.formatHint")}</TooltipContent>
        </Tooltip>
      ) : null}
      <CodeWrapToggle />
    </div>
  );
}
