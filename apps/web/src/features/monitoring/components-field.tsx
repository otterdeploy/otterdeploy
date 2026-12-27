/** The "Affected components" field the incident and maintenance forms share. */
import { Field, FieldLabel } from "@/shared/components/ui/field";

import { ComponentPicker } from "./component-picker";

export function ComponentsField({
  value,
  onChange,
}: {
  value: string[];
  onChange: (value: string[]) => void;
}) {
  return (
    <Field>
      <FieldLabel>Affected components</FieldLabel>
      <ComponentPicker value={value} onChange={onChange} />
    </Field>
  );
}
