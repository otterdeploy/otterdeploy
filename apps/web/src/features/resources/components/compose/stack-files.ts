import type { StackGrants } from "@otterdeploy/api/stack/compose/grants";

import { readableComposeFile } from "@otterdeploy/api/stack/compose/format";
import { withoutGrantNotices } from "@otterdeploy/api/stack/compose/grants";
import { missingGrants } from "@otterdeploy/api/stack/compose/missing-grants";
/**
 * The files of an inline stack as the editor sees them, and what is true of
 * them: which are edited, what is wrong, what a save sends. Pure, so the rules
 * are tested without a browser.
 */
import { parseCompose } from "@otterdeploy/api/stack/compose/parse";
import { detectComposeFilename } from "@otterdeploy/shared/compose";

import type { CodeProblem } from "@/shared/components/code-editor/code-editor";

/** What a single-file stack's compose file is called: it has no stored name. */
const DEFAULT_COMPOSE_NAME = "compose.yml";

export interface StackFile {
  path: string;
  /** What is stored, in the form it is shown in. */
  saved: string;
  isCompose: boolean;
}

export interface StackFiles {
  /** The compose file first, then the rest in the order they are stored. */
  files: StackFile[];
  /** The compose file is stored as JSON or one-line YAML and shown as readable
   *  YAML instead. Saving stores what is shown. */
  converted: boolean;
}

export type FileEdits = Record<string, { text: string; base: string }>;

/** Which entry of the tree is the compose file: the one that was named, else
 *  the conventional one, as the deploy resolves it. */
function composePathOf(stack: {
  composePath?: string | null;
  files?: ReadonlyArray<{ path: string }>;
}): string {
  return (
    stack.composePath ??
    detectComposeFilename(stack.files?.map((file) => file.path) ?? []) ??
    DEFAULT_COMPOSE_NAME
  );
}

export function stackFilesOf(input: {
  composeContent: string;
  composePath?: string | null;
  files?: ReadonlyArray<{ path: string; content: string }>;
}): StackFiles {
  const path = composePathOf(input);
  const saved = readableComposeFile(input.composeContent);
  const beside = (input.files ?? []).filter((file) => file.path !== path);
  return {
    files: [
      { path, saved, isCompose: true },
      ...beside.map((file) => ({ path: file.path, saved: file.content, isCompose: false })),
    ],
    converted: saved !== input.composeContent,
  };
}

export const textOf = (file: StackFile, edits: FileEdits): string =>
  edits[file.path]?.text ?? file.saved;

export const isEdited = (file: StackFile, edits: FileEdits): boolean =>
  textOf(file, edits) !== file.saved;

/** Someone saved this file after the edit was started. */
export function isOutdated(file: StackFile, edits: FileEdits): boolean {
  const edit = edits[file.path];
  return edit !== undefined && isEdited(file, edits) && edit.base !== file.saved;
}

/** Why this compose file cannot be saved, or null. The same parser the server
 *  and the deploy use, so what passes here is not refused there. */
export function composeProblem(text: string): CodeProblem | null {
  const parsed = parseCompose(text);
  if (parsed.isOk()) return null;
  return {
    // The line is shown on its own, next to a way to get there.
    message: parsed.error.message
      .replace(/^Invalid YAML: /, "")
      .replace(/ at line \d+,? column \d+$/, ""),
    line: parsed.error.line ?? null,
  };
}

/** What this compose file asks for and does not get, in the words the deploy
 *  log uses. Empty while the file cannot be read at all. */
export function composeWarnings(text: string, held: StackGrants): string[] {
  const parsed = parseCompose(text);
  if (parsed.isErr()) return [];
  return [...new Set(withoutGrantNotices(parsed.value.warnings, held))];
}

/** What a stack has until an installation administrator allows it more. */
export const NO_GRANTS: StackGrants = { dockerSocket: false, capabilities: [] };

/** What this compose file asks for that the stack has not been allowed. */
export function composeMissingGrants(text: string, held: StackGrants): StackGrants {
  const parsed = parseCompose(text);
  return parsed.isErr() ? NO_GRANTS : missingGrants(parsed.value.services, held);
}

/** A staged stack's file tree with a save applied to it. */
export function withSavedFiles<F extends { path: string; content: string }>(
  stack: { composePath?: string | null; files?: F[] },
  payload: ReturnType<typeof savePayload>,
): F[] | undefined {
  const composePath = composePathOf(stack);
  const edited = new Map(payload.files.map((file) => [file.path, file.content]));
  edited.set(composePath, payload.composeContent);
  return stack.files?.map((file) => ({ ...file, content: edited.get(file.path) ?? file.content }));
}

/** The body of `compose.updateContent`: the compose file always, the others
 *  only when they were edited. */
export function savePayload(files: StackFile[], edits: FileEdits) {
  const compose = files.find((file) => file.isCompose);
  const beside = files.filter((file) => !file.isCompose && isEdited(file, edits));
  return {
    composeContent: compose ? textOf(compose, edits) : "",
    files: beside.map((file) => ({ path: file.path, content: textOf(file, edits) })),
  };
}
