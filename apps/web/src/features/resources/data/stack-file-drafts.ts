/**
 * Unsaved edits to a stack's files, per file, in a localStorage-backed TanStack
 * DB collection. Same idea as the Variables page's drafts
 * (features/projects/data/variable-drafts.ts): switching tabs, closing the
 * drawer or reloading must not eat what someone typed into a 300-line file.
 *
 * A draft exists only while the text differs from the saved file. Saving or
 * resetting deletes it.
 */
import { createCollection, localStorageCollectionOptions } from "@tanstack/db";

interface StackFileDraft {
  /** `${stackKey}:${path}` */
  id: string;
  stackKey: string;
  path: string;
  text: string;
  /** The saved text the edit started from, so a file someone else saved in the
   *  meantime can be pointed out before it is replaced. */
  base: string;
}

export const stackFileDraftsCollection = createCollection(
  localStorageCollectionOptions({
    id: "stack-file-drafts",
    storageKey: "otterdeploy.stack-file-drafts",
    getKey: (draft: StackFileDraft) => draft.id,
    // Read synchronously when the editor mounts.
    startSync: true,
  }),
);

const draftId = (stackKey: string, path: string) => `${stackKey}:${path}`;

/** Keep the draft of one file in step with the editor; null drops it. */
export function writeStackFileDraft(
  stackKey: string,
  path: string,
  edit: { text: string; base: string } | null,
): void {
  const id = draftId(stackKey, path);
  const exists = stackFileDraftsCollection.has(id);
  if (!edit) {
    if (exists) stackFileDraftsCollection.delete(id);
    return;
  }
  if (!exists) {
    stackFileDraftsCollection.insert({ id, stackKey, path, ...edit });
    return;
  }
  stackFileDraftsCollection.update(id, (draft) => {
    draft.text = edit.text;
    draft.base = edit.base;
  });
}

export function readStackFileDrafts(
  stackKey: string,
): Record<string, { text: string; base: string }> {
  return Object.fromEntries(
    stackFileDraftsCollection.toArray
      .filter((draft) => draft.stackKey === stackKey)
      .map(({ path, text, base }) => [path, { text, base }]),
  );
}
