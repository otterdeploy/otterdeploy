/**
 * Schedule / edit a maintenance window. Times are typed in the viewer's zone
 * and stored as instants; the zone is named under the fields so a window
 * scheduled from another time zone reads unambiguously.
 */
import { idSchema } from "@otterdeploy/shared/id";
import { maintenanceMessageSchema, maintenanceTitleSchema } from "@otterdeploy/shared/monitoring";
import { Temporal } from "@otterdeploy/shared/temporal";
import { Result } from "better-result";
import { toast } from "sonner";
import * as z from "zod";

import { FieldDescription } from "@/shared/components/ui/field";
import { orpc } from "@/shared/server/orpc";

import { ComponentsField } from "./components-field";
import { invalidateMaintenance, type MaintenanceRow } from "./data/monitoring";
import { FormDialog } from "./form/form-dialog";
import { useDialogForm } from "./form/use-dialog-form";
import { addToIso, isoToLocalInput, localInputToIso, nextWholeHourIso, viewerZone } from "./format";
import { attempt } from "./persist";

const localTime = z.string().refine((v) => localInputToIso(v) !== null, "Enter a date and time.");

/** Form values hold the inputs' local wall-clock strings; ISO at submit. */
const schema = z
  .object({
    title: maintenanceTitleSchema,
    message: maintenanceMessageSchema,
    startsAt: localTime,
    endsAt: localTime,
    componentIds: z.array(z.string()),
  })
  .check((ctx) => {
    const start = localInputToIso(ctx.value.startsAt);
    const end = localInputToIso(ctx.value.endsAt);
    if (start && end && Temporal.Instant.compare(end, start) <= 0) {
      ctx.issues.push({
        code: "custom",
        path: ["endsAt"],
        message: "The window must end after it starts.",
        input: ctx.value,
      });
    }
  });

function defaults(existing: MaintenanceRow | null): z.infer<typeof schema> {
  const start = existing?.startsAt ?? nextWholeHourIso();
  const end = existing?.endsAt ?? addToIso(start, { hours: 1 });
  return {
    title: existing?.title ?? "",
    message: existing?.message ?? "",
    startsAt: isoToLocalInput(start),
    endsAt: isoToLocalInput(end),
    componentIds: existing ? [...existing.componentIds] : [],
  };
}

export function MaintenanceDialog({
  open,
  onOpenChange,
  existing,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existing: MaintenanceRow | null;
}) {
  const isEdit = existing !== null;
  const { form, dialog } = useDialogForm({
    defaultValues: defaults(existing),
    validator: schema,
    onOpenChange,
    submitLabel: isEdit ? "Save" : "Schedule",
    save: async (value) => {
      const startsAt = localInputToIso(value.startsAt);
      const endsAt = localInputToIso(value.endsAt);
      if (!startsAt || !endsAt) return Result.err("Enter a date and time.");
      const payload = {
        title: value.title,
        message: value.message,
        startsAt,
        endsAt,
        componentIds: z.array(idSchema.statusPageComponent).parse(value.componentIds),
      };
      const saved = await attempt(
        () =>
          existing
            ? orpc.monitoring.maintenance.update.call({
                id: existing.id,
                version: existing.version,
                ...payload,
              })
            : orpc.monitoring.maintenance.create.call(payload),
        "Could not save the maintenance window.",
      );
      if (saved.isOk()) {
        void invalidateMaintenance();
        toast.success(isEdit ? "Maintenance updated" : "Maintenance scheduled");
      }
      return saved;
    },
  });

  return (
    <FormDialog
      {...dialog}
      open={open}
      title={isEdit ? "Edit maintenance" : "Schedule maintenance"}
      size="lg"
    >
      <form.AppField name="title">
        {(field) => <field.TextField label="Title" placeholder="Database upgrade" />}
      </form.AppField>
      <div className="grid grid-cols-2 gap-3">
        <form.AppField name="startsAt">
          {(field) => <field.TextField label="Starts" type="datetime-local" />}
        </form.AppField>
        <form.AppField name="endsAt">
          {(field) => <field.TextField label="Ends" type="datetime-local" />}
        </form.AppField>
      </div>
      <FieldDescription className="-mt-2">Times in {viewerZone()}.</FieldDescription>
      <form.AppField name="message">
        {(field) => (
          <field.TextareaField
            label="Notice"
            rows={3}
            placeholder="What will be unavailable, and what to expect."
          />
        )}
      </form.AppField>
      <form.Field name="componentIds">
        {(field) => <ComponentsField value={field.state.value} onChange={field.handleChange} />}
      </form.Field>
    </FormDialog>
  );
}
