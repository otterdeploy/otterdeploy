import * as React from "react";

import { cn } from "@/shared/lib/utils";

/**
 * Grows with its text (`field-sizing-content`), which makes the browser ignore
 * `rows`: a field asking for eight lines came out two lines tall. So `rows` is
 * its minimum height here, and it scrolls once it would outgrow the window.
 */
function Textarea({ className, rows, style, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content max-h-[60vh] min-h-16 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
        className,
      )}
      rows={rows}
      style={rows ? { minHeight: `calc(${rows}lh + 1rem)`, ...style } : style}
      {...props}
    />
  );
}

export { Textarea };
