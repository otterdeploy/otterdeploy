/** What a stack's compose file asks for and does not get. */
import type { ParsedCompose } from "../../stack/compose";
import type { ComposeRecord } from "./queries";

import { withoutGrantNotices } from "../../stack/compose/volumes";
import { stackHostBindGrants } from "./queries";

/** The parser's warnings, less what it could not know about this stack, plus
 *  what it could not see. */
export function stackWarnings(
  parsed: Pick<ParsedCompose, "services" | "warnings">,
  compose: Pick<ComposeRecord["compose"], "source" | "files" | "dockerSocketGrantedAt">,
): string[] {
  const warnings = stackHostBindGrants(compose).dockerSocket
    ? withoutGrantNotices(parsed.warnings)
    : parsed.warnings;
  // A git stack's binds come out of its repo (./repo-binds.ts).
  if (compose.source !== "inline" || compose.files.length > 0) return [...warnings];
  return [
    ...warnings,
    ...parsed.services.flatMap((svc) =>
      svc.volumes
        .filter((mount) => mount.type === "bind" && mount.source?.startsWith("."))
        .map(
          (mount) =>
            `service "${svc.name}": \`${mount.source}\` is not mounted. This stack is a compose ` +
            "file only, with no files beside it",
        ),
    ),
  ];
}
