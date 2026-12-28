/** What pressing "Format" does, wherever the button is: say why it could not,
 *  or that there was nothing to do, and hand back new text only when there is. */
import type { TFunction } from "i18next";

import { formatComposeFile } from "@otterdeploy/api/stack/compose/format";
import { toast } from "sonner";

export function formatOrExplain(text: string, t: TFunction): string | null {
  const formatted = formatComposeFile(text);
  if (formatted.isErr()) {
    toast.error(t("codeEditor.formatFailed"), {
      description: formatted.error.message.split("\n")[0],
    });
    return null;
  }
  if (formatted.value === text) {
    toast(t("codeEditor.formatNoChange"));
    return null;
  }
  return formatted.value;
}
