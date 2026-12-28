/**
 * The one text editor for files: compose YAML, the files beside it, dotenv
 * blocks, Caddy directives. It owns the things each page used to get wrong on
 * its own (height, scrolling, wrapping, colours), so a page only says what the
 * text is and what to do with it.
 *
 * Height comes from `sizing`, never from the number of lines alone:
 *   - `fill` takes all the room its container has and scrolls inside, down to a
 *     floor. The container has to be a flex column, or have a height.
 *   - `content` grows with the text between a floor and a ceiling, then scrolls.
 *     For a field among other fields.
 * Pass `className` to change the floor or the ceiling.
 */
import { type Ref, useImperativeHandle, useRef } from "react";

import { type Diagnostic, linter, lintGutter } from "@codemirror/lint";
import { EditorView, keymap } from "@codemirror/view";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";

import { cn } from "@/shared/lib/utils";

import { type CodeLanguage, LANGUAGE_EXTENSION } from "./languages";
import { codeTheme } from "./theme";
import { useCodeWrap } from "./use-code-wrap";

/** What is wrong with the text, and on which 1-based line when that is known. */
export interface CodeProblem {
  message: string;
  line: number | null;
}

export interface CodeEditorHandle {
  focus: () => void;
  /** Put the cursor on a line and scroll it into view. */
  goToLine: (line: number) => void;
}

export interface CodeEditorProps {
  value: string;
  onChange?: (value: string) => void;
  language: CodeLanguage;
  /** Accessible name. */
  label: string;
  sizing: "fill" | "content";
  className?: string;
  /** Selectable and searchable, but not editable. */
  readOnly?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  /** Marked in the gutter and underlined. Omit where nothing is validated. */
  problem?: CodeProblem | null;
  /** ⌘S / Ctrl+S. The browser's own save dialog never opens while it is set. */
  onSave?: () => void;
  ref?: Ref<CodeEditorHandle>;
}

const FRAME: Record<CodeEditorProps["sizing"], string> = {
  fill: "h-full min-h-60 flex-1",
  content: "flex max-h-96 min-h-24 flex-col",
};

/** The editor inside the frame. `fill` is pinned to the frame's edges because
 *  CodeMirror otherwise sizes itself to its lines and a percentage height only
 *  resolves under some parents. `content` is a flex item, so the frame's
 *  ceiling is what makes it scroll. */
const SURFACE: Record<CodeEditorProps["sizing"], string> = {
  fill: "absolute inset-0 [&_.cm-editor]:h-full",
  content: "flex min-h-0 flex-1 flex-col [&_.cm-editor]:min-h-0 [&_.cm-editor]:flex-1",
};

function problemMarker(problem: CodeProblem | null) {
  return linter(
    (view): Diagnostic[] => {
      if (!problem?.line) return [];
      const line = view.state.doc.line(Math.min(problem.line, view.state.doc.lines));
      return [{ from: line.from, to: line.to, severity: "error", message: problem.message }];
    },
    { delay: 0 },
  );
}

function saveKey(onSave: () => void) {
  return keymap.of([
    {
      key: "Mod-s",
      preventDefault: true,
      run: () => {
        onSave();
        return true;
      },
    },
  ]);
}

export function CodeEditor({
  value,
  onChange,
  language,
  label,
  sizing,
  className,
  readOnly = false,
  placeholder,
  autoFocus,
  problem,
  onSave,
  ref,
}: CodeEditorProps) {
  const editor = useRef<ReactCodeMirrorRef>(null);
  const { wrap } = useCodeWrap();

  useImperativeHandle(
    ref,
    () => ({
      focus: () => editor.current?.view?.focus(),
      goToLine: (line) => {
        const view = editor.current?.view;
        if (!view) return;
        const at = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines)).from;
        view.dispatch({
          selection: { anchor: at },
          effects: EditorView.scrollIntoView(at, { y: "center" }),
        });
        view.focus();
      },
    }),
    [],
  );

  const extensions = [
    codeTheme,
    LANGUAGE_EXTENSION[language],
    EditorView.contentAttributes.of({ "aria-label": label }),
    wrap ? EditorView.lineWrapping : [],
    problem === undefined ? [] : [lintGutter(), problemMarker(problem)],
    onSave ? saveKey(onSave) : [],
  ];

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- only stops a key the editor already handled; adds no interaction.
    <div
      role="group"
      data-slot="code-editor"
      data-sizing={sizing}
      // Escape that CodeMirror used itself (closing its find bar) must not also
      // close the dialog or drawer the editor sits in.
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.defaultPrevented) e.stopPropagation();
      }}
      className={cn(
        "relative min-w-0 overflow-hidden rounded-lg border border-input bg-(--code-surface) text-[12.5px] transition-colors [--code-surface:var(--card)]",
        !readOnly && "focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50",
        problem && !readOnly && "border-destructive/60",
        FRAME[sizing],
        className,
      )}
    >
      <CodeMirror
        ref={editor}
        value={value}
        onChange={onChange}
        readOnly={readOnly}
        theme="none"
        extensions={extensions}
        placeholder={placeholder}
        // On the next frame: a dialog moves focus to its first button as it
        // opens, after the editor exists.
        onCreateEditor={(view) => {
          if (autoFocus) requestAnimationFrame(() => view.focus());
        }}
        spellCheck={false}
        basicSetup={{
          lineNumbers: true,
          foldGutter: sizing === "fill",
          highlightActiveLine: !readOnly,
          highlightActiveLineGutter: !readOnly,
          autocompletion: false,
        }}
        className={SURFACE[sizing]}
      />
    </div>
  );
}
