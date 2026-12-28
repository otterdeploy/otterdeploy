/** The dot a tab label carries for its `mark` (see PanelTabDef). */
export function PanelTabMark({ mark }: { mark: string | undefined }) {
  if (!mark) return null;
  return (
    <span title={mark} className="size-1.5 shrink-0 rounded-full bg-warning">
      <span className="sr-only">{mark}</span>
    </span>
  );
}
