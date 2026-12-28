/**
 * Compose's variable syntax, read into pieces: plain text and references.
 *
 *   `$$`                       a literal `$`, whatever comes after it
 *   `$NAME`, `${NAME}`         the variable
 *   `${NAME:-text}`            `text` when it is unset or empty (`-`: unset)
 *   `${NAME:?text}`            required (`?` likewise)
 *   `${NAME:+text}`            `text` when it is set and not empty (`+`: set)
 *
 * `text` may hold references of its own. Any other `$` is plain text: that
 * includes the platform's `${{…}}`, which is resolved later, against resources.
 * https://docs.docker.com/reference/compose-file/interpolation/
 *
 * PURE and browser-safe: the create wizard reads files with it too.
 */

export interface VarRef {
  name: string;
  operator: "" | "-" | ":-" | "?" | ":?" | "+" | ":+";
  /** What follows the operator, unread. */
  argument: string;
  /** Written `$NAME`, which a shell in the container would expand as well. */
  bare: boolean;
  /** The reference as the file has it. */
  raw: string;
}

const NAME = /[A-Za-z_][A-Za-z0-9_]*/y;
const OPERATORS = [":-", ":?", ":+", "-", "?", "+", ""] as const;

function nameAt(value: string, at: number): string | null {
  NAME.lastIndex = at;
  return NAME.exec(value)?.[0] ?? null;
}

/** The index of the brace that closes the one before `from`, or -1. */
function closingBrace(value: string, from: number): number {
  let open = 1;
  for (let i = from; i < value.length; i++) {
    if (value[i] === "{") open += 1;
    else if (value[i] === "}") open -= 1;
    if (open === 0) return i;
  }
  return -1;
}

/** The reference that starts at the `$` at `at`, or null when none does. */
function refAt(value: string, at: number): VarRef | null {
  const braced = value[at + 1] === "{";
  const name = nameAt(value, at + (braced ? 2 : 1));
  if (!name) return null;
  if (!braced) return { name, operator: "", argument: "", bare: true, raw: `$${name}` };

  const start = at + 2 + name.length;
  const end = closingBrace(value, start);
  if (end === -1) return null;
  const rest = value.slice(start, end);
  const operator = OPERATORS.find((op) => rest.startsWith(op)) ?? "";
  if (operator === "" && rest !== "") return null;
  return {
    name,
    operator,
    argument: rest.slice(operator.length),
    bare: false,
    raw: value.slice(at, end + 1),
  };
}

/** `value` as text and references, in order; the text is already unescaped. */
export function parseVarSyntax(value: string): Array<string | VarRef> {
  const pieces: Array<string | VarRef> = [];
  let text = "";
  let at = 0;
  while (at < value.length) {
    const dollar = value.indexOf("$", at);
    if (dollar === -1) break;
    text += value.slice(at, dollar);
    const ref = value[dollar + 1] === "$" ? null : refAt(value, dollar);
    if (ref) {
      pieces.push(text, ref);
      text = "";
      at = dollar + ref.raw.length;
    } else {
      text += "$";
      at = dollar + (value[dollar + 1] === "$" ? 2 : 1);
    }
  }
  pieces.push(text + value.slice(at));
  return pieces.filter((piece) => piece !== "");
}
