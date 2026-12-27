import { createFormHookContexts } from "@tanstack/react-form";

// Leaf module, as in the new-resource wizard: field components read the
// contexts from here and `kit.ts` imports the field components, so neither
// side imports the other.
export const { fieldContext, formContext, useFieldContext, useFormContext } =
  createFormHookContexts();
