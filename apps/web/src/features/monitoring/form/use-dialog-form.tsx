import type { Result } from "better-result";
import type * as z from "zod";

/**
 * The form half every Monitoring dialog shares: a form bound to the schema,
 * the server's refusal kept in state, and one `close` that resets both. The
 * caller says what saving does (`save`) and gets back the props `FormDialog`
 * needs; fields are rendered from the returned `form`.
 */
import { useState } from "react";

import { useMonitoringForm } from "./kit";

export function useDialogForm<V extends object>({
  defaultValues,
  validator,
  onOpenChange,
  submitLabel,
  save,
  onClosed,
}: {
  defaultValues: V;
  validator: z.ZodType<unknown, V>;
  onOpenChange: (open: boolean) => void;
  submitLabel: string;
  /** Resolve Ok to close the dialog, or Err(message) to show it above the fields. */
  save: (value: V) => Promise<Result<unknown, string>>;
  /** Extra state the dialog owns, reset along with the form. */
  onClosed?: () => void;
}) {
  const [serverError, setServerError] = useState<string | null>(null);
  const form = useMonitoringForm({
    defaultValues,
    validators: { onChange: validator },
    onSubmit: async ({ value }) => {
      setServerError(null);
      const saved = await save(value);
      if (saved.isErr()) {
        setServerError(saved.error);
        return;
      }
      close();
    },
  });
  const close = () => {
    form.reset();
    setServerError(null);
    onClosed?.();
    onOpenChange(false);
  };

  const dialog = {
    onOpen: () => onOpenChange(true),
    onClose: close,
    onSubmit: () => void form.handleSubmit(),
    serverError,
    submit: (
      <form.AppForm>
        <form.SubmitButton>{submitLabel}</form.SubmitButton>
      </form.AppForm>
    ),
  };
  return { form, dialog };
}
