/**
 * Turn a compose file into readable block-style YAML without changing what it
 * says.
 *
 * Two entry points:
 *   - `formatComposeFile` is the explicit "Format" action. It may move a comment
 *     along with its key and re-order keys, but never drops either.
 *   - `readableComposeFile` is what every write path and the editor use. It only
 *     touches a file NOBODY wrote by hand (single-line JSON from an API client,
 *     a flow-style dump); anything with block structure, a comment or an anchor
 *     comes back byte for byte.
 *
 * The result is parsed again and compared with the input before it is returned,
 * so a formatting bug surfaces as an error here rather than as a stack that
 * deploys something else.
 *
 * Browser-safe: the editor formats client-side (see __tests__/browser-safe.test.ts).
 */
import type { ComposeFile } from "@otterdeploy/shared/compose";

import { Result, TaggedError } from "better-result";
import { type Document, isAlias, isMap, parseDocument, visit } from "yaml";

import { childMap, orderKeys, spaceOut, styleNodes } from "./format-style";

class ComposeFormatError extends TaggedError("ComposeFormatError")<{
  message: string;
  /** 1-based line of the syntax error, when that is why it could not format. */
  line: number | null;
}>() {}

/** `intAsBigInt`: a byte count past 2^53 must not be rounded. `compat`: also
 *  quote strings that only a YAML 1.1 reader would misread (`yes`, `0777`). */
const PARSE_OPTIONS = { merge: true, intAsBigInt: true, compat: "yaml-1.1" } as const;

/** A service on one line longer than this was not written by a person. */
const HAND_WRITTEN_WIDTH = 120;

/** Deep equality over parsed YAML. Key order is not part of a mapping's
 *  meaning; everything else, including the type of every scalar, is. */
function sameMeaning(a: unknown, b: unknown): boolean {
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    return [...a].every(([key, value]) => b.has(key) && sameMeaning(value, b.get(key)));
  }
  if (Array.isArray(a)) {
    return (
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameMeaning(item, b[index]))
    );
  }
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

const meaningOf = (doc: Document.Parsed): unknown => doc.toJS({ mapAsMap: true });

/** One attempt. Null when the output would not mean the same as the input. */
function render(text: string, machineWritten: boolean, reorder: boolean): string | null {
  const attempt = Result.try(() => {
    const before = meaningOf(parseDocument(text, PARSE_OPTIONS));
    const doc = parseDocument(text, PARSE_OPTIONS);
    if (!isMap(doc.contents)) return null;
    styleNodes(doc, machineWritten);
    if (reorder) orderKeys(doc, doc.contents);
    spaceOut(doc.contents, machineWritten);
    // lineWidth 0 never folds, so a long command stays on the line it was on.
    const out = doc.toString({
      lineWidth: 0,
      flowCollectionPadding: false,
      nullStr: "",
      doubleQuotedMinMultiLineLength: Number.MAX_SAFE_INTEGER,
    });
    const after = parseDocument(out, PARSE_OPTIONS);
    return after.errors.length === 0 && sameMeaning(before, meaningOf(after)) ? out : null;
  });
  // An alias moved above its anchor throws; `format` retries without moving.
  return attempt.isOk() ? attempt.value : null;
}

/**
 * JSON, or YAML dumped in flow style. A comment or an anchor means a person has
 * been in the file, so it is theirs however it looks.
 */
function isMachineWritten(doc: Document.Parsed): boolean {
  const root = doc.contents;
  if (!isMap(root) || root.items.length === 0) return false;
  let touchedByHand = Boolean(doc.comment ?? doc.commentBefore);
  visit(doc, {
    Node: (_key, node) => {
      if (isAlias(node) || node.anchor || node.comment || node.commentBefore) touchedByHand = true;
      return touchedByHand ? visit.BREAK : undefined;
    },
  });
  if (touchedByHand) return false;
  if (root.flow) return true;
  const services = childMap(root, "services");
  if (!services) return false;
  return (
    services.flow === true ||
    services.items.some(({ value }) => {
      if (!isMap(value) || !value.flow || !value.range) return false;
      return value.range[1] - value.range[0] > HAND_WRITTEN_WIDTH;
    })
  );
}

function format(doc: Document.Parsed, text: string): Result<string, ComposeFormatError> {
  const machineWritten = isMachineWritten(doc);
  const out = render(text, machineWritten, true) ?? render(text, machineWritten, false);
  return out === null
    ? Result.err(
        new ComposeFormatError({
          message: "This file can't be formatted without changing what it means",
          line: null,
        }),
      )
    : Result.ok(out);
}

/** Format a compose file as block-style YAML. The parsed meaning is identical;
 *  comments and anchors are kept. */
export function formatComposeFile(text: string): Result<string, ComposeFormatError> {
  const doc = parseDocument(text, PARSE_OPTIONS);
  const problem = doc.errors[0];
  if (problem) {
    const line = problem.linePos?.[0].line ?? null;
    return Result.err(new ComposeFormatError({ message: problem.message, line }));
  }
  return format(doc, text);
}

/**
 * The file as it should be stored and shown: a machine-written one as readable
 * YAML, anything else exactly as it is. Never fails: a file that does not parse
 * or cannot be formatted safely comes back unchanged, for the parser to report.
 */
export function readableComposeFile(text: string): string {
  // Every machine-written shape has a flow mapping in it. A cheap way out for
  // the manifest saves that carry a stack along without touching it.
  if (!text.includes("{")) return text;
  const doc = parseDocument(text, PARSE_OPTIONS);
  if (doc.errors.length > 0 || !isMachineWritten(doc)) return text;
  return format(doc, text).unwrapOr(text);
}

/**
 * {@link readableComposeFile} for a stack that may carry a file tree. Only the
 * compose file is touched: a `config.json` beside it is JSON on purpose.
 */
export function readableComposeEntry<F extends ComposeFile>(
  content: string,
  files: readonly F[],
  composePath: string | null | undefined,
): { content: string; files: F[] } {
  return {
    content: readableComposeFile(content),
    files: files.map((file) =>
      file.path === composePath ? { ...file, content: readableComposeFile(file.content) } : file,
    ),
  };
}
