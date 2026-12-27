/** Append one update to an incident's timeline and move its status with it. */
import { incidentMessageSchema, incidentStatusSchema } from "@otterdeploy/shared/monitoring";
import { Result } from "better-result";
import { toast } from "sonner";
import * as z from "zod";

import { orpc } from "@/shared/server/orpc";

import { type IncidentRow, invalidateIncidents } from "./data/monitoring";
import { FormDialog } from "./form/form-dialog";
import { useDialogForm } from "./form/use-dialog-form";
import { attempt } from "./persist";

const schema = z.object({ status: incidentStatusSchema, message: incidentMessageSchema });

/** The status an update usually moves to from the current one. */
function nextStatus(current: IncidentRow["status"]): IncidentRow["status"] {
  switch (current) {
    case "investigating":
      return "identified";
    case "identified":
      return "monitoring";
    case "monitoring":
      return "resolved";
    case "resolved":
      return "resolved";
  }
}

export function IncidentUpdateDialog({
  incident,
  onOpenChange,
}: {
  /** The incident to update; null keeps the dialog closed. */
  incident: IncidentRow | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { form, dialog } = useDialogForm({
    defaultValues: {
      status: incident ? nextStatus(incident.status) : "investigating",
      message: "",
    } satisfies z.infer<typeof schema>,
    validator: schema,
    onOpenChange,
    submitLabel: "Post update",
    save: async (value) => {
      if (!incident) return Result.ok(undefined);
      const saved = await attempt(
        () =>
          orpc.monitoring.incidents.addUpdate.call({
            incidentId: incident.id,
            version: incident.version,
            status: value.status,
            message: value.message,
          }),
        "Could not post the update.",
      );
      if (saved.isOk()) {
        void invalidateIncidents();
        toast.success("Update posted");
      }
      return saved;
    },
  });

  return (
    <FormDialog
      {...dialog}
      open={incident !== null}
      title="Post update"
      subtitle={incident?.title}
      size="lg"
    >
      <form.AppField name="status">{(field) => <field.IncidentStatusField />}</form.AppField>
      <form.AppField name="message">
        {(field) => <field.TextareaField label="Update" rows={4} />}
      </form.AppField>
    </FormDialog>
  );
}
