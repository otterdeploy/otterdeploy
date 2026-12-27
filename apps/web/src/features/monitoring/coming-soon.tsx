/**
 * The one way Monitoring says "this part of the product does not exist yet".
 *
 * Custom-domain activation and subscriber email are not built. Per CLAUDE.md an unbuilt feature shows a "Coming soon" placeholder, never a
 * state that reads as if it were running ("awaiting runtime", "pending
 * activation"). This is that placeholder: a quiet inline label, used once per
 * surface at the place the missing data would appear, never per row.
 */
import { Badge } from "@/shared/components/ui/badge";

export function ComingSoon({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
      <span>{label}</span>
      <Badge variant="secondary" className="font-normal">
        Coming soon
      </Badge>
    </span>
  );
}
