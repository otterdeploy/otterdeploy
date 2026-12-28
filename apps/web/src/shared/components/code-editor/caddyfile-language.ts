/**
 * Caddyfile highlighting for the editor, the same reading of the format the
 * read-only viewer has (features/projects/components/networking/caddyfile-highlight):
 * a line starts with a directive, `{x}` is a placeholder, `#` starts a comment.
 */
import type { StreamParser } from "@codemirror/language";

interface CaddyState {
  /** The next word is the first on its line, so it names a directive. */
  atLineStart: boolean;
}

export const caddyfile: StreamParser<CaddyState> = {
  name: "caddyfile",
  startState: () => ({ atLineStart: true }),
  token(stream, state) {
    if (stream.sol()) state.atLineStart = true;
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    const first = state.atLineStart;
    if (stream.match(/^[{}](?=\s|$)/)) return "punctuation";
    state.atLineStart = false;
    if (stream.match(/^\{[^{}\s][^{}]*\}/)) return "atom";
    if (stream.match(/^"[^"]*"?/)) return "string";
    // A placeholder ends the word it sits in: `/srv/{host}/public`.
    if (!stream.match(/^[^\s{}]+/)) stream.next();
    const word = stream.current();
    if (first) return word.startsWith("@") ? "labelName" : "propertyName";
    return /^\d/.test(word) ? "number" : null;
  },
  languageData: { commentTokens: { line: "#" } },
};
