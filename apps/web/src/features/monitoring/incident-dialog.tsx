/**
 * Report an incident, or edit one's header (title, affected components,
 * internal postmortem). Reporting also writes the first timeline update;
 * later updates go through {@link IncidentUpdateDialog}.
 */
import { idSchema } from "@otterdeploy/shared/id";
import {
  incidentMessageSchema,
  incidentStatusSchema,
  incidentTitleSchema,
  postmortemSchema,
} from "@otterdeploy/shared/monitoring";
import { toast } from "sonner";
import * as z from "zod";

import { orpc } from "@/shared/server/orpc";

import { ComponentsField } from "./components-field";
import { type IncidentRow, invalidateIncidents } from "./data/monitoring";
import { FormDialog } from "./form/form-dialog";
import { useDialogForm } from "./form/use-dialog-form";
import { attempt } from "./persist";

const reportSchema = z.object({
  title: incidentTitleSchema,
  status: incidentStatusSchema,
  message: incidentMessageSchema,
  componentIds: z.array(z.string()),
});

const editSchema = z.object({
  title: incidentTitleSchema,
  postmortem: postmortemSchema,
  componentIds: z.array(z.string()),
});

function reportDefaults(): z.infer<typeof reportSchema> {
  return { title: "", status: "investigating", message: "", componentIds: [] };
}

function editDefaults(existing: IncidentRow): z.infer<typeof editSchema> {
  return {
    title: existing.title,
    postmortem: existing.postmortem,
    componentIds: [...existing.componentIds],
  };
}

/** The picker holds plain strings; brand them at the call boundary. */
const componentIdList = z.array(idSchema.statusPageComponent);

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function IncidentDialog({
  open,
  onOpenChange,
  existing,
}: DialogProps & { existing: IncidentRow | null }) {
  return existing ? (
    <EditIncidentDialog open={open} onOpenChange={onOpenChange} existing={existing} />
  ) : (
    <ReportIncidentDialog open={open} onOpenChange={onOpenChange} />
  );
}

function ReportIncidentDialog({ open, onOpenChange }: DialogProps) {
  const { form, dialog } = useDialogForm({
    defaultValues: reportDefaults(),
    validator: reportSchema,
    onOpenChange,
    submitLabel: "Report",
    save: async (value) => {
      const saved = await attempt(
        () =>
          orpc.monitoring.incidents.create.call({
            title: value.title,
            status: value.status,
            message: value.message,
            componentIds: componentIdList.parse(value.componentIds),
          }),
        "Could not report the incident.",
      );
      if (saved.isOk()) {
        void invalidateIncidents();
        toast.success("Incident reported");
      }
      return saved;
    },
  });

  return (
    <FormDialog {...dialog} open={open} title="Report incident" size="lg">
      <form.AppField name="title">
        {(field) => <field.TextField label="Title" placeholder="Elevated checkout latency" />}
      </form.AppField>
      <form.AppField name="status">{(field) => <field.IncidentStatusField />}</form.AppField>
      <form.AppField name="message">
        {(field) => <field.TextareaField label="Update" rows={4} />}
      </form.AppField>
      <form.Field name="componentIds">
        {(field) => <ComponentsField value={field.state.value} onChange={field.handleChange} />}
      </form.Field>
    </FormDialog>
  );
}

function EditIncidentDialog({
  open,
  onOpenChange,
  existing,
}: DialogProps & { existing: IncidentRow }) {
  const { form, dialog } = useDialogForm({
    defaultValues: editDefaults(existing),
    validator: editSchema,
    onOpenChange,
    submitLabel: "Save",
    save: async (value) => {
      const saved = await attempt(
        () =>
          orpc.monitoring.incidents.update.call({
            id: existing.id,
            version: existing.version,
            title: value.title,
            postmortem: value.postmortem,
            componentIds: componentIdList.parse(value.componentIds),
          }),
        "Could not save the incident.",
      );
      if (saved.isOk()) {
        void invalidateIncidents();
        toast.success("Incident updated");
      }
      return saved;
    },
  });

  return (
    <FormDialog {...dialog} open={open} title="Edit incident" size="lg">
      <form.AppField name="title">{(field) => <field.TextField label="Title" />}</form.AppField>
      <form.Field name="componentIds">
        {(field) => <ComponentsField value={field.state.value} onChange={field.handleChange} />}
      </form.Field>
      <form.AppField name="postmortem">
        {(field) => <field.TextareaField label="Postmortem (internal)" rows={5} />}
      </form.AppField>
    </FormDialog>
  );
}
