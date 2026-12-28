/** A stack as the API answers it. */
import type { ComposeRecord } from "./queries";

import { parseCompose } from "../../stack/compose";
import { stackGrants } from "./grants";
import { stackWarnings } from "./stack-warnings";

export function toView(rec: ComposeRecord) {
  return {
    resourceId: rec.resource.id,
    name: rec.resource.name,
    source: rec.compose.source,
    composeContent: rec.compose.composeContent,
    stackName: rec.compose.stackName,
    services: rec.compose.services,
    exposed: rec.compose.exposed,
    dockerSocketGranted: stackGrants(rec.compose).dockerSocket,
    grantedCapabilities: rec.compose.grantedCapabilities,
  };
}

/** One stack, with every file it is made of. */
export async function toDetail(rec: ComposeRecord) {
  // A git stack whose first build is not done has no file yet.
  const parsed = parseCompose(rec.compose.composeContent ?? "");
  return {
    ...toView(rec),
    warnings: parsed.isOk() ? await stackWarnings(parsed.value, rec.compose) : [],
    composePath: rec.compose.composePath,
    files: rec.compose.files.map(({ path, content }) => ({ path, content })),
  };
}
