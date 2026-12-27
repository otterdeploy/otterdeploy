/**
 * Field components for the Monitoring forms, registered on `useMonitoringForm`
 * (kit.ts) the way the new-resource wizard registers its own. Each reads its
 * field from context, shows the schema's message under the input once the
 * field has been touched, and nothing else: no hints, no helper copy.
 */
import type { ComponentProps } from "react";

import { Button } from "@/shared/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/shared/components/ui/field";
import { Input } from "@/shared/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/shared/components/ui/select";
import { Textarea } from "@/shared/components/ui/textarea";

import { STATUS_OPTIONS } from "../status-options";
import { useFieldContext, useFormContext } from "./contexts";

function useFieldView<T>() {
  const field = useFieldContext<T>();
  const { errors, isTouched } = field.state.meta;
  return { field, invalid: errors.length > 0 || undefined, errors: isTouched ? errors : [] };
}

export function TextField({
  label,
  mono = false,
  hint,
  hideLabel = false,
  ...props
}: {
  label: string;
  mono?: boolean;
  /** A computed line under the input, such as the URL the value produces. */
  hint?: string;
  /** Keep the label for assistive tech but not for the eye (inline add rows). */
  hideLabel?: boolean;
} & Omit<ComponentProps<typeof Input>, "value" | "onChange" | "onBlur" | "id" | "name">) {
  const { field, invalid, errors } = useFieldView<string>();
  return (
    <Field data-invalid={invalid}>
      <FieldLabel htmlFor={field.name} className={hideLabel ? "sr-only" : undefined}>
        {label}
      </FieldLabel>
      <Input
        {...props}
        id={field.name}
        className={mono ? "font-mono" : undefined}
        value={field.state.value}
        onBlur={field.handleBlur}
        onChange={(e) => field.handleChange(e.target.value)}
      />
      {hint ? <FieldDescription className="font-mono text-xs">{hint}</FieldDescription> : null}
      <FieldError errors={errors} />
    </Field>
  );
}

export function TextareaField({
  label,
  ...props
}: { label: string } & Omit<
  ComponentProps<typeof Textarea>,
  "value" | "onChange" | "onBlur" | "id" | "name"
>) {
  const { field, invalid, errors } = useFieldView<string>();
  return (
    <Field data-invalid={invalid}>
      <FieldLabel htmlFor={field.name}>{label}</FieldLabel>
      <Textarea
        {...props}
        id={field.name}
        value={field.state.value}
        onBlur={field.handleBlur}
        onChange={(e) => field.handleChange(e.target.value)}
      />
      <FieldError errors={errors} />
    </Field>
  );
}

export function NumberField({
  label,
  ...props
}: { label: string } & Omit<
  ComponentProps<typeof Input>,
  "value" | "onChange" | "onBlur" | "id" | "name" | "type"
>) {
  const { field, invalid, errors } = useFieldView<number>();
  return (
    <Field data-invalid={invalid}>
      <FieldLabel htmlFor={field.name}>{label}</FieldLabel>
      <Input
        {...props}
        id={field.name}
        type="number"
        inputMode="numeric"
        value={field.state.value}
        onBlur={field.handleBlur}
        onChange={(e) => field.handleChange(e.target.valueAsNumber)}
      />
      <FieldError errors={errors} />
    </Field>
  );
}

export interface SelectOption {
  value: string;
  label: string;
}

export function SelectField({
  label,
  options,
  className,
}: {
  label: string;
  options: readonly SelectOption[];
  className?: string;
}) {
  const { field } = useFieldView<string>();
  return (
    <Field>
      <FieldLabel htmlFor={field.name}>{label}</FieldLabel>
      <Select
        value={field.state.value}
        items={[...options]}
        onValueChange={(value) => {
          if (options.some((o) => o.value === value) && typeof value === "string") {
            field.handleChange(value);
          }
        }}
      >
        <SelectTrigger id={field.name} className={className ?? "w-full"}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** The dialog's primary action: disabled until the schema accepts the values. */
export function SubmitButton({ children }: { children: React.ReactNode }) {
  const form = useFormContext();
  return (
    <form.Subscribe selector={(s) => [s.canSubmit, s.isSubmitting] as const}>
      {([canSubmit, isSubmitting]) => (
        <Button type="submit" size="sm" disabled={!canSubmit || isSubmitting}>
          {children}
        </Button>
      )}
    </form.Subscribe>
  );
}

/** The status an incident, or an update to one, is in. */
export function IncidentStatusField() {
  return <SelectField label="Status" options={STATUS_OPTIONS} className="w-48" />;
}
