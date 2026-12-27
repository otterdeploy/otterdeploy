/**
 * The page's state and address, with Publish / Unpublish for admins and
 * owners. Everyone else sees the state and nothing to press.
 */
import { useState } from "react";

import { Button } from "@/shared/components/ui/button";
import { orpc } from "@/shared/server/orpc";

import type { StatusPageDetail } from "./status-page-editor";

import { invalidateStatusPages } from "./data/monitoring";
import { formatExact, formatStamp } from "./format";
import { report } from "./persist";
import { PublishedBadge } from "./published-badge";

export function PublishBar({
  page,
  orgSlug,
  canPublish,
}: {
  page: StatusPageDetail;
  orgSlug: string;
  canPublish: boolean;
}) {
  const [pending, setPending] = useState(false);
  const flip = async (publish: boolean) => {
    setPending(true);
    const call = publish
      ? orpc.monitoring.statusPages.publish.call({ id: page.id, version: page.version })
      : orpc.monitoring.statusPages.unpublish.call({ id: page.id, version: page.version });
    await report(
      call.then(() => invalidateStatusPages()),
      {
        success: publish ? "Page published" : "Page unpublished",
        failure: publish ? "Could not publish the page." : "Could not unpublish the page.",
      },
    );
    setPending(false);
  };
  const href = `/status/${orgSlug}/${page.slug}`;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg px-4 py-3 ring-1 ring-foreground/10">
      <PublishedBadge published={page.publishedAt !== null} />
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="font-mono text-xs text-muted-foreground underline-offset-4 hover:underline"
      >
        {href}
      </a>
      {page.publishedAt ? (
        <span className="text-xs text-muted-foreground" title={formatExact(page.publishedAt)}>
          since {formatStamp(page.publishedAt)}
        </span>
      ) : null}
      <div className="ml-auto flex items-center gap-2">
        {canPublish ? (
          page.publishedAt ? (
            <Button variant="outline" size="sm" disabled={pending} onClick={() => void flip(false)}>
              Unpublish
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={pending || page.visibility !== "public"}
              title={page.visibility !== "public" ? "Set visibility to public first." : undefined}
              onClick={() => void flip(true)}
            >
              Publish
            </Button>
          )
        ) : null}
      </div>
    </div>
  );
}
