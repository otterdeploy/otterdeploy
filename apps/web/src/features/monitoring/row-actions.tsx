/**
 * The trailing "…" menu on a monitoring row: Edit, and Remove behind the
 * shared confirm (access-loss grade: a styled confirm, no typed phrase).
 */
import { useState } from "react";

import { Delete01Icon, MoreHorizontalIcon, PencilEdit01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { TypedConfirmDialog } from "@/shared/components/typed-confirm-dialog";
import { Button } from "@/shared/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/shared/components/ui/dropdown-menu";

export function RowActions({
  label,
  onEdit,
  onRemove,
  removeLabel = "Remove",
  removeDescription,
}: {
  /** What the row is, for the menu's accessible name and the confirm title. */
  label: string;
  onEdit?: () => void;
  onRemove: () => void;
  removeLabel?: string;
  removeDescription: string;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              className="text-muted-foreground"
              aria-label={`Actions for ${label}`}
            />
          }
        >
          <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40">
          {onEdit ? (
            <>
              <DropdownMenuItem onClick={onEdit}>
                <HugeiconsIcon icon={PencilEdit01Icon} strokeWidth={2} />
                Edit
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onClick={() => setConfirmOpen(true)}
          >
            <HugeiconsIcon icon={Delete01Icon} strokeWidth={2} />
            {removeLabel}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <TypedConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`${removeLabel} ${label}?`}
        description={removeDescription}
        confirmLabel={removeLabel}
        onConfirm={() => {
          setConfirmOpen(false);
          onRemove();
        }}
      />
    </>
  );
}
