/** Turns line wrapping on and off, for every code editor on this device. */
import { TextWrapIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useTranslation } from "react-i18next";

import { Button } from "@/shared/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";

import { useCodeWrap } from "./use-code-wrap";

export function CodeWrapToggle() {
  const { t } = useTranslation();
  const { wrap, toggle } = useCodeWrap();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("codeEditor.wrap")}
            aria-pressed={wrap}
            onClick={toggle}
            className="text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
          >
            <HugeiconsIcon icon={TextWrapIcon} strokeWidth={2} className="size-3.5" />
          </Button>
        }
      />
      <TooltipContent>{t(wrap ? "codeEditor.wrapOn" : "codeEditor.wrapOff")}</TooltipContent>
    </Tooltip>
  );
}
