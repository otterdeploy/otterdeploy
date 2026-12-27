import { type ReactNode, useState } from "react";

import { cn } from "@/shared/lib/utils";

/**
 * A panel that mounts the first time it is shown and stays alive from then on,
 * only hidden. For content that owns a live connection (a shell).
 *
 * Not `<Activity>`: hiding one runs its effect cleanups, which closes the
 * socket and kills the shell on every tab switch. Not `display: none` either:
 * a terminal measured at 0×0 resizes itself on the way back and wrecks its
 * scrollback. The panel must be positioned by `className` (e.g. `absolute
 * inset-0`) so a hidden one takes no space from its siblings.
 */
export function KeepMounted({
  shown,
  className,
  children,
}: {
  shown: boolean;
  className: string;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(shown);
  if (shown && !opened) setOpened(true);
  if (!opened) return null;
  return (
    <div className={cn(className, !shown && "invisible")} inert={!shown}>
      {children}
    </div>
  );
}
