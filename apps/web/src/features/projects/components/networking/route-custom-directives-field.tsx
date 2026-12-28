/**
 * The raw-Caddyfile section of the route policy dialog (od-f4rb): a labeled
 * CodeEditor plus the inline rejection message from Caddy's /adapt
 * validation. Split out of route-directives-dialog so that file stays a
 * dialog + save shell.
 */

import { CodeEditor } from "@/shared/components/code-editor/code-editor";

export function CustomDirectivesField({
  value,
  onValueChange,
  error,
}: {
  value: string;
  onValueChange: (value: string) => void;
  /** Caddy's rejection message for the last save attempt, shown inline next
   *  to the editor rather than only as a toast: the user needs it while
   *  fixing the text. Null when the draft hasn't been rejected. */
  error: string | null;
}) {
  return (
    <div className="grid gap-1.5">
      <span className="text-sm leading-none font-medium">Custom directives</span>
      <p className="text-xs text-muted-foreground">
        Raw Caddyfile lines for this site block. Validated against the live edge config before they
        apply; a rejected block is rolled back and never served.
      </p>
      <CodeEditor
        sizing="content"
        language="caddyfile"
        label="Custom directives"
        value={value}
        onChange={onValueChange}
        placeholder={'header X-Robots-Tag "noindex"'}
        className="max-h-72 min-h-28"
      />
      {error ? <p className="font-mono text-xs break-all text-destructive">{error}</p> : null}
    </div>
  );
}
