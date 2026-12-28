/** Edits to a stack's files: state while typing, mirrored to the drafts
 *  collection so they outlive the panel (see data/stack-file-drafts.ts). */
import { useState } from "react";

import {
  readStackFileDrafts,
  writeStackFileDraft,
} from "@/features/resources/data/stack-file-drafts";

import type { FileEdits, StackFile } from "./stack-files";

export function useStackFileEdits(stackKey: string) {
  const [edits, setEdits] = useState<FileEdits>(() => readStackFileDrafts(stackKey));

  /** Replace every edit at once; also how a reset is undone. */
  const replace = (next: FileEdits) => {
    for (const path of new Set([...Object.keys(edits), ...Object.keys(next)])) {
      writeStackFileDraft(stackKey, path, next[path] ?? null);
    }
    setEdits(next);
  };

  const edit = (file: StackFile, text: string) => {
    const next = { ...edits };
    if (text === file.saved) delete next[file.path];
    else next[file.path] = { text, base: edits[file.path]?.base ?? file.saved };
    writeStackFileDraft(stackKey, file.path, next[file.path] ?? null);
    setEdits(next);
  };

  /** After a save: drop the edits that were sent, and rebase text typed while
   *  the save was in flight onto what is stored now. */
  const settle = (sent: Record<string, string>, stored: StackFile[]) => {
    const remaining = (current: FileEdits): FileEdits =>
      Object.fromEntries(
        Object.entries(current).flatMap(([path, { text, base }]) => {
          if (sent[path] === text) return [];
          return [[path, { text, base: stored.find((f) => f.path === path)?.saved ?? base }]];
        }),
      );
    setEdits(remaining);
    // Read back rather than closed over: the panel may have been closed, or
    // more typed, since the save started.
    const drafts = readStackFileDrafts(stackKey);
    const left = remaining(drafts);
    for (const path of Object.keys(drafts)) writeStackFileDraft(stackKey, path, left[path] ?? null);
  };

  return { edits, edit, replace, settle };
}
