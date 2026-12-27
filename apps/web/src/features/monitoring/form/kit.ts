import { createFormHook } from "@tanstack/react-form";

import { fieldContext, formContext } from "./contexts";
import {
  IncidentStatusField,
  NumberField,
  SelectField,
  SubmitButton,
  TextareaField,
  TextField,
} from "./fields";

/** `useForm` with the Monitoring field components attached: `<form.AppField>`. */
export const { useAppForm: useMonitoringForm } = createFormHook({
  fieldContext,
  formContext,
  fieldComponents: { TextField, TextareaField, NumberField, SelectField, IncidentStatusField },
  formComponents: { SubmitButton },
});
