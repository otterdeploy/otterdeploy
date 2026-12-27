import type { Result } from "better-result";

/**
 * One input and an Add button on a single row: how a status page takes a new
 * custom hostname or subscriber. Validates with the field's own schema, shows
 * the server's refusal under the input, and clears itself on success.
 */
import { useState } from "react";

import { PlusSignIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import * as z from "zod";

import { Button } from "@/shared/components/ui/button";
import { FieldError } from "@/shared/components/ui/field";

import { useMonitoringForm } from "./form/kit";

export function InlineAdd({
  label,
  placeholder,
  valueSchema,
  mono = false,
  type = "text",
  onAdd,
}: {
  label: string;
  placeholder: string;
  valueSchema: z.ZodType<string, string>;
  mono?: boolean;
  type?: "text" | "email";
  onAdd: (value: string) => Promise<Result<unknown, string>>;
}) {
  const [serverError, setServerError] = useState<string | null>(null);
  const form = useMonitoringForm({
    defaultValues: { value: "" },
    validators: { onChange: z.object({ value: valueSchema }) },
    onSubmit: async ({ value }) => {
      setServerError(null);
      const added = await onAdd(value.value);
      if (added.isErr()) {
        setServerError(added.error);
        return;
      }
      form.reset();
    },
  });

  return (
    <form
      noValidate
      className="flex max-w-xl items-start gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <div className="flex-1">
        <form.AppField name="value">
          {(field) => (
            <field.TextField
              label={label}
              hideLabel
              mono={mono}
              type={type}
              placeholder={placeholder}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
            />
          )}
        </form.AppField>
        {serverError ? <FieldError>{serverError}</FieldError> : null}
      </div>
      <form.Subscribe selector={(s) => [s.canSubmit, s.isSubmitting, s.values.value] as const}>
        {([canSubmit, isSubmitting, value]) => (
          <Button
            type="submit"
            variant="outline"
            size="sm"
            className="h-8"
            disabled={!canSubmit || isSubmitting || value.trim() === ""}
          >
            <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} />
            Add
          </Button>
        )}
      </form.Subscribe>
    </form>
  );
}
