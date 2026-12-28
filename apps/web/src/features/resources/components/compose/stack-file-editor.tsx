import type { StackGrants } from "@otterdeploy/api/stack/compose/grants";

/**
 * The Compose tab's editor: every file of an inline stack, one at a time, over
 * a footer that always says what is unsaved, what is wrong, and what a save
 * does and does not do.
 *
 * It fills the panel. The editor scrolls inside; the file strip above it and
 * the actions below it never leave the screen.
 */
import { useRef, useState } from "react";

import { Result } from "better-result";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { CodeEditor, type CodeEditorHandle } from "@/shared/components/code-editor/code-editor";
import { languageForPath } from "@/shared/components/code-editor/languages";

import type { StackAccess } from "./stack-file-notices";

import { formatOrExplain } from "./format-action";
import { StackFileBar } from "./stack-file-bar";
import { StackFileFooter } from "./stack-file-footer";
import {
  composeMissingGrants,
  composeProblem,
  composeWarnings,
  isEdited,
  isOutdated,
  NO_GRANTS,
  savePayload,
  type StackFiles,
  textOf,
} from "./stack-files";
import { useStackFileEdits } from "./use-stack-file-edits";

export type SaveStackFiles = (payload: ReturnType<typeof savePayload>) => Promise<StackFiles>;

/** What the server knows of a deployed stack. */
interface LiveStack {
  /** About the file as it is saved: some of it only the server can tell. */
  warnings: readonly string[];
  held: StackGrants;
  changeAccess: StackAccess["change"];
}

/** What the footer says about the compose file as it is on screen. */
function noticesOf(text: string, edited: boolean, live: LiveStack | undefined) {
  if (!live) return { warnings: composeWarnings(text, NO_GRANTS) };
  const { held, changeAccess } = live;
  return {
    warnings: edited ? composeWarnings(text, held) : live.warnings,
    access: { held, missing: composeMissingGrants(text, held), change: changeAccess },
  };
}

export function StackFileEditor({
  stackKey,
  stack,
  onSave,
  saving,
  redeploy,
  live,
}: {
  /** What unsaved edits are remembered under. */
  stackKey: string;
  stack: StackFiles;
  /** Resolves with the files as stored; rejects after reporting the failure. */
  onSave: SaveStackFiles;
  saving: boolean;
  /** Absent for a staged stack: nothing is running yet, so saving only changes
   *  what the first deploy will use. */
  redeploy?: { run: () => void; pending: boolean };
  live?: LiveStack;
}) {
  const { t } = useTranslation();
  const editor = useRef<CodeEditorHandle>(null);
  const { edits, edit, replace, settle } = useStackFileEdits(stackKey);
  const [openPath, setOpenPath] = useState<string | null>(null);
  // Saved here and not redeployed yet, for as long as this panel is open.
  const [savedNotLive, setSavedNotLive] = useState(false);

  const { files } = stack;
  const compose = files.find((file) => file.isCompose);
  const open = files.find((file) => file.path === openPath) ?? files[0];
  if (!open || !compose) return null;

  const composeText = textOf(compose, edits);
  const problem = composeProblem(composeText);
  const edited = files.filter((file) => isEdited(file, edits));
  const canSave = !problem && !saving && (edited.length > 0 || stack.converted);

  const save = async (thenRedeploy: boolean) => {
    if (!canSave) return;
    const payload = savePayload(files, edits);
    const sent = Object.fromEntries([
      [compose.path, payload.composeContent],
      ...payload.files.map((file) => [file.path, file.content]),
    ]);
    const stored = await Result.tryPromise(() => onSave(payload));
    if (stored.isErr()) return;
    settle(sent, stored.value.files);
    setSavedNotLive(!thenRedeploy);
    if (thenRedeploy) redeploy?.run();
  };

  const format = () => {
    const formatted = formatOrExplain(textOf(open, edits), t);
    if (formatted !== null) edit(open, formatted);
    editor.current?.focus();
  };

  const reset = () => {
    const discarded = edits;
    replace({});
    toast(t("resources.composeFile.resetDone"), {
      action: { label: t("resources.composeFile.undo"), onClick: () => replace(discarded) },
    });
  };

  const goToProblem = () => {
    setOpenPath(compose.path);
    // The compose file's editor may only mount with this click.
    requestAnimationFrame(() => editor.current?.goToLine(problem?.line ?? 1));
  };

  return (
    <div className="flex flex-1 flex-col">
      <StackFileBar
        files={files}
        openPath={open.path}
        editedPaths={new Set(edited.map((file) => file.path))}
        onOpen={setOpenPath}
        onFormat={open.isCompose ? format : undefined}
        formatDisabled={open.isCompose && problem?.line != null}
      />
      <CodeEditor
        // One editor per file, so undo never crosses from one into another.
        key={open.path}
        ref={editor}
        sizing="fill"
        label={open.path}
        language={open.isCompose ? "yaml" : languageForPath(open.path)}
        value={textOf(open, edits)}
        onChange={(text) => edit(open, text)}
        problem={open.isCompose ? problem : null}
        onSave={() => void save(false)}
        className="mx-4 sm:mx-6"
      />
      <StackFileFooter
        problem={problem}
        {...noticesOf(composeText, isEdited(compose, edits), live)}
        onGoToProblem={goToProblem}
        editedCount={edited.length}
        outdated={files.some((file) => isOutdated(file, edits))}
        converted={stack.converted}
        savedNotLive={savedNotLive}
        canSave={canSave}
        saving={saving}
        redeploy={
          redeploy && {
            pending: redeploy.pending,
            run: () => {
              setSavedNotLive(false);
              redeploy.run();
            },
          }
        }
        onReset={reset}
        onSave={(thenRedeploy) => void save(thenRedeploy)}
      />
    </div>
  );
}
