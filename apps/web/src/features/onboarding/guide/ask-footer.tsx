import type { ReactNode } from "react";

import { ArrowLeft01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Button } from "@/shared/components/ui/button";
import { Spinner } from "@/shared/components/ui/spinner";

import { useGuide } from "./use-guide";

export interface FooterAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pending?: boolean;
  icon?: ReactNode;
}

export function AskFooter({
  primary,
  showBack = true,
  link,
  waiting,
}: {
  primary?: FooterAction;
  showBack?: boolean;
  link?: { label: string; onClick: () => void };
  waiting?: string;
}) {
  const { back } = useGuide();
  return (
    <div className="flex flex-col gap-3 pt-6">
      {waiting ? (
        <div className="flex h-10 items-center justify-center gap-2 rounded-[10px] bg-muted text-sm text-muted-foreground">
          <Spinner className="size-4" />
          {waiting}
        </div>
      ) : (
        <div className="flex gap-2">
          {showBack && back ? (
            <Button variant="outline" size="lg" className="h-10" onClick={back}>
              <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={2} />
              Back
            </Button>
          ) : null}
          {primary ? (
            <Button
              size="lg"
              className="h-10 flex-1"
              disabled={primary.disabled || primary.pending}
              onClick={primary.onClick}
            >
              {primary.pending ? <Spinner /> : primary.icon}
              {primary.label}
              {primary.icon || primary.pending ? null : (
                <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={2} />
              )}
            </Button>
          ) : null}
        </div>
      )}
      {link ? (
        <button
          type="button"
          onClick={link.onClick}
          className="self-center text-[13px] font-medium underline decoration-foreground/30 underline-offset-[3px] hover:decoration-foreground"
        >
          {link.label}
        </button>
      ) : null}
    </div>
  );
}
