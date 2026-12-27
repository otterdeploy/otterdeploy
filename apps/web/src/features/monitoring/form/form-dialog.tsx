/**
 * The shell every Monitoring dialog shares: title, optional subtitle, the
 * server's refusal in an Alert above the fields, and Cancel beside the primary
 * action. It owns layout only; the caller owns the form and what submit does.
 */
import { Alert, AlertDescription } from "@/shared/components/ui/alert";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";

export function FormDialog({
  open,
  onOpen,
  onClose,
  onSubmit,
  title,
  subtitle,
  serverError,
  submit,
  size = "md",
  children,
}: {
  open: boolean;
  /** Radix asked to open (controlled by the caller). */
  onOpen: () => void;
  /** Cancel, Escape or click-away: the caller resets its form here. */
  onClose: () => void;
  onSubmit: () => void;
  title: string;
  subtitle?: string;
  serverError: string | null;
  /** The primary button, usually `<form.AppForm><form.SubmitButton>…`. */
  submit: React.ReactNode;
  size?: "md" | "lg";
  children: React.ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpen() : onClose())}>
      <DialogContent className={size === "lg" ? "sm:max-w-lg" : "sm:max-w-md"}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {subtitle ? <DialogDescription>{subtitle}</DialogDescription> : null}
        </DialogHeader>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
        >
          {serverError ? (
            <Alert variant="destructive">
              <AlertDescription>{serverError}</AlertDescription>
            </Alert>
          ) : null}
          {children}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            {submit}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
