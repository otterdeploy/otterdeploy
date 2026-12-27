import { Badge } from "@/shared/components/ui/badge";

/** Whether a status page is on the internet: the only state the control plane knows. */
export function PublishedBadge({ published }: { published: boolean }) {
  return published ? (
    <Badge variant="outline" className="text-success">
      Published
    </Badge>
  ) : (
    <Badge variant="outline">Draft</Badge>
  );
}
